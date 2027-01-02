import assert from "node:assert/strict";
import { launchBrowser } from "../engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
const evidence = process.env.EVIDENCE_DIR;
const headers = {
  "X-OpenDirector-Request": "1",
  "X-OpenDirector-Session": crypto.randomUUID(),
  "Content-Type": "application/json",
};
const call = async (path, body) => {
  const response = await fetch(api + "/api" + path, {
    headers,
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  assert.ok(response.ok, await response.clone().text());
  return response.json();
};
const health = await call("/creation-test-health");
assert.equal(health.isolated, true);
assert.equal(health.assistantFixture, true);
const projectId = crypto.randomUUID();
await call(`/creation/projects/${projectId}/commands`, {
  projectId,
  commandId: crypto.randomUUID(),
  type: "project.create",
  payload: { name: `Asset delete ${projectId.slice(0, 8)}` },
});
const browser = await launchBrowser();
const page = await browser.newPage({
  locale: "en-US",
  viewport: { width: 1600, height: 1000 },
  ...(evidence ? { recordVideo: { dir: evidence, size: { width: 1600, height: 1000 } } } : {}),
});
await page.addInitScript(() => {
  localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
  localStorage.setItem("opendirector.locale.v1", "en-US");
});
await page.route(/\/assistant\/runtimes(?:\?.*)?$/, (route) =>
  route.fulfill({
    json: [{
      id: "default", label: "Default", group: "default", modelSource: "settings",
      modelOverride: false, supportsSkills: true, supportsAsk: true,
      available: true, status: "ready",
    }],
  }),
);
await page.route(/\/assistant\/runtimes\/default\/status$/, (route) =>
  route.fulfill({
    json: {
      id: "default", label: "Default", group: "default", modelSource: "settings",
      modelOverride: false, engine: "default", supportsSkills: true, supportsAsk: true,
      available: true, status: "ready",
    },
  }),
);
page.setDefaultTimeout(20000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const shot = async (name) => {
  if (evidence) await page.screenshot({ path: `${evidence}/${name}.png` });
};
const path = `/creation/projects/${projectId}/assistant`;
try {
  await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
  await page.getByText("Saved on this device", { exact: true }).waitFor();
  if (await page.getByRole("button", { name: "Edit in this window" }).count()) {
    await page.getByRole("button", { name: "Edit in this window" }).click();
  }
  await page.locator('.cw-workspace[data-edit-mode="edit"]').waitFor();
  await page.getByTestId("workspace-mode-agent").click();
  await page.locator('.cw-workspace[data-workspace-mode="agent"]').waitFor();
  const panel = page.locator("#canvas-assistant");
  await panel.waitFor();
  await panel.locator(".cw-chat-reference-editor").waitFor();
  await call("/creation-test-assistant-gate", { open: true });
  const asset = await page.evaluate(async ({ projectId }) => {
    const { creationClient } = await import("/src/backend/creationClient.ts");
    const client = creationClient(projectId);
    await client.refresh();
    await client.command("asset.writeText", { name: "chat-only-reference.md", text: "only chat references this asset" });
    return client.snapshot.assets.find((candidate) => candidate.name === "chat-only-reference.md");
  }, { projectId });
  assert.ok(asset?.id);
  const composer = panel.locator(".cw-chat-reference-editor");
  await composer.fill("Use the attached note");
  await panel.locator("[data-chat-project-assets]").click();
  const chatList = panel.getByRole("dialog", { name: "Asset list", exact: true });
  await chatList.waitFor();
  const referenceRow = chatList.locator(`[data-reference-asset="${asset.id}"]`);
  await referenceRow.waitFor();
  await referenceRow.click();
  await chatList.waitFor({ state: "hidden" });
  await composer.locator("[data-reference]").waitFor();
  await panel.getByRole("button", { name: "Send message", exact: true }).click();
  for (let attempt = 0; attempt < 150; attempt++) {
    const state = await call(path);
    const reply = state.messages.at(-1);
    if (reply?.role === "assistant" && reply.status === "complete" && state.messages.at(-2)?.assets?.some((entry) => entry.id === asset.id)) break;
    await page.waitForTimeout(100);
    assert.ok(attempt < 149, `conversation did not reference asset: ${JSON.stringify(state.messages)}`);
  }
  await shot("01-chat-reference");
  await page.getByTestId("workspace-mode-canvas").click();
  await page.locator('.cw-workspace[data-workspace-mode="canvas"]').waitFor();
  await page.getByRole("button", { name: "Asset list", exact: true }).click();
  const list = page.getByRole("dialog", { name: "Asset list", exact: true });
  await list.waitFor();
  const checkbox = list.getByRole("checkbox", { name: "Select asset: chat-only-reference.md", exact: true });
  await checkbox.waitFor();
  await checkbox.check();
  await shot("02-selected-asset");
  await list.getByRole("button", { name: "Delete selected (1)", exact: true }).click();
  await list.getByText("Permanently delete the 1 selected assets", { exact: false }).waitFor();
  assert.equal(
    await list.getByText("These dependencies still use the assets. Resolve the references first.", { exact: true }).count(),
    0,
  );
  await shot("03-delete-confirm");
  assert.equal(await list.getByRole("button", { name: "Confirm permanent deletion", exact: true }).count(), 1);
  await list.getByRole("button", { name: "Confirm permanent deletion", exact: true }).click();
  await checkbox.waitFor({ state: "detached" });
  await shot("04-deleted");
  await list.getByRole("button", { name: "Close asset list", exact: true }).click();
  await page.reload();
  await page.getByText("Saved on this device", { exact: true }).waitFor();
  const snapshot = await call(`/creation/projects/${projectId}`);
  assert.equal(snapshot.assets.some((entry) => entry.id === asset.id), false);
  const conversation = await call(path);
  const frozen = conversation.messages.at(-2)?.assets?.find((entry) => entry.id === asset.id);
  assert.ok(frozen);
  assert.equal(frozen.assetRef?.assetId, asset.id);
  assert.equal(frozen.assetRef?.fingerprint, asset.fingerprint);
  assert.equal(frozen.assetRef?.revision, asset.revision);
  await shot("05-reloaded");
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ passed: true, projectId, assetId: asset.id }));
} finally {
  await browser.close();
}
