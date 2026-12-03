/**
 * Reproduction: a steer submitted while a bash call is running detaches the
 * call (placeholder tool result) — and the run must then continue and answer
 * the steering message in the same run. Regression guard for the report
 * "after the detach the UI went idle and the steering message was never
 * answered".
 *
 * Built on the upstream suite harness pieces (faux provider, in-memory
 * session/settings/registry) with the plus AgentSession wrapper, like
 * test/compaction/midrun-resume.test.ts.
 */

import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "@earendil-works/pi-agent-core";
import {
	type FauxResponseStep,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
	streamSimple,
} from "@earendil-works/pi-ai/compat";
import { describe, expect, it } from "vitest";
import { AuthStorage } from "../../../coding-agent/src/core/auth-storage.ts";
import type { ExtensionRunner } from "../../../coding-agent/src/core/extensions/index.ts";
import { convertToLlm } from "../../../coding-agent/src/core/messages.ts";
import { SessionManager } from "../../../coding-agent/src/core/session-manager.ts";
import { SettingsManager } from "../../../coding-agent/src/core/settings-manager.ts";
import type { ResourceLoader } from "../../../coding-agent/src/index.ts";
import { createInMemoryModelRegistry, getModelRuntime } from "../../../coding-agent/test/model-runtime-test-utils.ts";
import { createTestExtensionsResult, createTestResourceLoader } from "../../../coding-agent/test/utilities.ts";
import { AgentSession, type AgentSessionEvent } from "../../src/coding-agent/core/agent-session.ts";

async function createPlusHarness(responses: FauxResponseStep[]) {
	const fauxProvider = registerFauxProvider();
	fauxProvider.setResponses(responses);
	const model = fauxProvider.getModel();

	const sessionManager = SessionManager.inMemory();
	const settingsManager = SettingsManager.inMemory();
	const authStorage = AuthStorage.inMemory();
	await authStorage.modify(model.provider, async () => ({ type: "api_key", key: "faux-key" }));
	const modelRegistry = await createInMemoryModelRegistry(authStorage);
	modelRegistry.registerProvider(model.provider, {
		baseUrl: model.baseUrl,
		apiKey: "faux-key",
		api: fauxProvider.api,
		models: fauxProvider.models.map((registeredModel) => ({
			id: registeredModel.id,
			name: registeredModel.name,
			api: registeredModel.api,
			reasoning: registeredModel.reasoning,
			input: registeredModel.input,
			inputLimits: registeredModel.inputLimits,
			cost: registeredModel.cost,
			contextWindow: registeredModel.contextWindow,
			maxTokens: registeredModel.maxTokens,
			baseUrl: registeredModel.baseUrl,
		})),
	});

	const extensionRunnerRef: { current?: ExtensionRunner } = {};
	const agent = new Agent({
		getApiKey: () => "faux-key",
		streamFn: streamSimple,
		initialState: { model, systemPrompt: "", tools: [] },
		convertToLlm,
		transformContext: async (messages) => messages,
	});
	const extensionsResult = await createTestExtensionsResult([], process.cwd());
	const resourceLoader: ResourceLoader = createTestResourceLoader({ extensionsResult });

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd: process.cwd(),
		modelRuntime: getModelRuntime(modelRegistry),
		resourceLoader,
		extensionRunnerRef,
	});

	const events: AgentSessionEvent[] = [];
	session.subscribe((event) => {
		events.push(event);
	});

	return { session, faux: fauxProvider, events, cleanup: () => fauxProvider.unregister() };
}

async function waitFor(condition: () => boolean, description: string, timeoutMs = 5000): Promise<void> {
	const start = Date.now();
	while (!condition()) {
		if (Date.now() - start > timeoutMs) throw new Error(`Timed out waiting for ${description}`);
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

describe("steer during a running bash call (integration)", () => {
	it("detaches the call and answers the steer in the same run", async () => {
		const { session, faux, events, cleanup } = await createPlusHarness([
			fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" })]),
			fauxAssistantMessage("steer answer"),
		]);
		try {
			const promptPromise = session.prompt("run a long command");
			await waitFor(() => events.some((event) => event.type === "tool_execution_start"), "the bash call to start");

			await session.steer("what is the status?");
			await promptPromise;
			await session.waitForIdle();

			// The run continued past the detached call and answered the steer.
			expect(faux.state.callCount).toBe(2);
			const texts = session.agent.state.messages.flatMap((message) => {
				if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return [];
				return typeof message.content === "string"
					? [message.content]
					: message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
			});
			expect(texts.some((text) => text.includes("what is the status?"))).toBe(true);
			expect(texts.some((text) => text.includes("detached as background task"))).toBe(true);
			expect(texts.some((text) => text.includes("steer answer"))).toBe(true);
			expect(session.isStreaming).toBe(false);
		} finally {
			// Kills the detached sleep 30.
			session.dispose();
			cleanup();
		}
	});

	it("keeps the detached task alive past the steer answer and delivers its completion", async () => {
		const marker = join(tmpdir(), `pi-steer-detach-${process.pid}-${Date.now()}`);
		const { session, faux, events, cleanup } = await createPlusHarness([
			fauxAssistantMessage([fauxToolCall("bash", { command: `sleep 2; echo done > ${marker}` })]),
			fauxAssistantMessage("steer answer"),
			fauxAssistantMessage("task completion acknowledged"),
		]);
		try {
			const promptPromise = session.prompt("run a long command");
			await waitFor(() => events.some((event) => event.type === "tool_execution_start"), "the bash call to start");

			await session.steer("what is the status?");
			await promptPromise;
			await session.waitForIdle();

			// The steer run has ended. The task must still be running: the run's
			// end must not kill the detached process.
			expect(session.isStreaming).toBe(false);
			expect(existsSync(marker)).toBe(false);

			// The task finishes after the run that owned it has ended...
			await waitFor(() => existsSync(marker), "the detached command to finish", 10_000);

			// ...and its completion is delivered as a roam.task-finished message
			// that triggers a new turn.
			await waitFor(
				() =>
					session.agent.state.messages.some(
						(message) => message.role === "custom" && message.customType === "roam.task-finished",
					),
				"the roam.task-finished notification",
			);
			await waitFor(() => faux.state.callCount === 3, "the notification turn");
			await session.waitForIdle();

			// The completion is wrapped as a tool execution: hosts render the
			// tool-shaped `details` as a card (see background-tasks.ts).
			const completionMessage = session.agent.state.messages.find(
				(message) => message.role === "custom" && message.customType === "roam.task-finished",
			);
			expect((completionMessage as { details?: unknown } | undefined)?.details).toEqual({
				toolName: "background_task",
				taskId: 1,
				command: expect.any(String),
				status: "completed",
				exitCode: 0,
				output: expect.any(String),
			});

			const texts = session.agent.state.messages.flatMap((message) => {
				if (message.role === "custom" && message.customType === "roam.task-finished") {
					return [typeof message.content === "string" ? message.content : ""];
				}
				if (message.role !== "user" && message.role !== "assistant" && message.role !== "toolResult") return [];
				return typeof message.content === "string"
					? [message.content]
					: message.content.flatMap((block) => (block.type === "text" ? [block.text] : []));
			});
			expect(texts.some((text) => text.includes("finished with exit code 0"))).toBe(true);
			expect(texts.some((text) => text.includes("task completion acknowledged"))).toBe(true);
		} finally {
			session.dispose();
			cleanup();
			rmSync(marker, { force: true });
		}
	});
});
