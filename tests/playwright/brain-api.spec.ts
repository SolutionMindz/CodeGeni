import { expect, test } from "@playwright/test";
import { createFixtureWorkspace } from "./helpers/workspace";

const brainBaseUrl = process.env.CODEGENI_BRAIN_BASE_URL;

test.describe("CodeGeni Brain API", () => {
  test.skip(!brainBaseUrl, "Set CODEGENI_BRAIN_BASE_URL to run the reasoning brain suite.");

  test("GET /health responds with ok", async ({ request }) => {
    const response = await request.get(`${brainBaseUrl}/health`);
    const body = await response.json();

    expect(response.ok()).toBeTruthy();
    expect(body).toMatchObject({ status: "ok" });
    expect(["eshi", "langgraph"]).toContain(body.agent);
  });

  test("POST /tasks produces a LangGraph plan and events", async ({ request }, testInfo) => {
    const health = await (await request.get(`${brainBaseUrl}/health`)).json();
    test.skip(health.agent !== "langgraph", "Brain is running the Eshi LLM agent; see the Eshi test below.");
    const workspaceRoot = await createFixtureWorkspace(testInfo);

    const response = await request.post(`${brainBaseUrl}/tasks`, {
      data: {
        goal: "inspect fibonacci implementation",
        workspaceRoot
      }
    });
    const body = await response.json();

    expect(response.ok()).toBeTruthy();
    expect(body.plan.length).toBeGreaterThan(0);
    expect(body.events.map((event: { stage: string }) => event.stage)).toEqual(
      expect.arrayContaining(["plan", "memory", "code_intel", "tool", "summary"])
    );
    expect(Object.keys(body.artifacts).length).toBeGreaterThan(0);
  });

  test("POST /tasks runs Eshi and returns a summary with tool results", async ({ request }, testInfo) => {
    test.setTimeout(300_000);
    const health = await (await request.get(`${brainBaseUrl}/health`)).json();
    test.skip(health.agent !== "eshi", "Brain has no LLM configured.");
    const workspaceRoot = await createFixtureWorkspace(testInfo);

    const response = await request.post(`${brainBaseUrl}/tasks`, {
      data: { goal: "List the files in this workspace. Do not change anything.", workspaceRoot, mode: "manual" },
      timeout: 300_000
    });
    const body = await response.json();

    expect(response.ok()).toBeTruthy();
    expect(typeof body.summary).toBe("string");
    expect(body.summary.length).toBeGreaterThan(0);
    expect(body.events.map((event: { stage: string }) => event.stage)).toEqual(
      expect.arrayContaining(["plan", "summary"])
    );
    expect(Array.isArray(body.artifacts.toolResults)).toBeTruthy();
  });
});
