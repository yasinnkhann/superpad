import { expect, test } from "@playwright/test";

const MOD = process.platform === "darwin" ? "Meta" : "Control";

test("core workspace flows: sidebar pins, Cmd+F selection & toggle, >250 scanner results, activity history, and password rotation", async ({
  page,
}) => {
  const username = `e2e_${Date.now().toString(36)}`;
  const pass1 = "first-master-pass-123";
  const pass2 = "second-master-pass-456";

  // 1. Register a fresh user
  await page.goto("/");
  await page.getByRole("button", { name: "Create Account" }).click();
  await page.getByPlaceholder("your-username").fill(username);
  await page.getByPlaceholder("At least 6 characters").fill(pass1);
  await page.getByPlaceholder("Re-enter master password").fill(pass1);
  await page.locator("form").getByRole("button", { name: "Create Account" }).click();

  await page.waitForURL("**/workspace");
  await expect(page.getByText("Synced", { exact: true }).first()).toBeVisible();

  // 2. Pinned root note (welcome.md) should appear under PINNED, not duplicated under NOTES
  const sidebar = page.locator("aside");
  await expect(sidebar.getByText("welcome.md")).toHaveCount(1);

  // 3. Import a note with 320 matching blocks + a unique needle for Cmd+F selection test
  const blocks = Array.from(
    { length: 320 },
    (_, i) => `alpha block-${i + 1}\nhttps://example.com/${i + 1}`
  );
  blocks[0] = "alpha block-1 target-needle\nhttps://example.com/1";
  const importedText = blocks.join("\n\n");

  await page.locator('input[type="file"]').setInputFiles({
    name: "items.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(importedText, "utf-8"),
  });
  await expect(page.getByText('Imported "items.txt"')).toBeVisible();

  // 4. Select "target-needle" in CodeMirror, press Cmd/Ctrl+F -> pre-filled & matches 1/1
  const cmContent = page.locator(".cm-content");
  await cmContent.click();
  const firstLine = page.locator(".cm-content .cm-line").first();
  await expect(firstLine).toContainText("target-needle");
  await page.evaluate(() => {
    const line = document.querySelector(".cm-content .cm-line");
    if (!line || !line.firstChild) return;
    const text = line.textContent ?? "";
    const start = text.indexOf("target-needle");
    if (start === -1) return;
    const range = document.createRange();
    range.setStart(line.firstChild, start);
    range.setEnd(line.firstChild, start + "target-needle".length);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
  });
  await expect(page.getByText(/Sel: 13 chars/)).toBeVisible();

  await page.keyboard.press(`${MOD}+f`);
  const findInput = page.getByPlaceholder("Find...");
  await expect(findInput).toBeVisible();
  await expect(findInput).toHaveValue("target-needle");
  await expect(page.getByText("1/1")).toBeVisible();

  // Pressing Cmd/Ctrl+F again toggles the Find bar closed
  await page.keyboard.press(`${MOD}+f`);
  await expect(findInput).toBeHidden();

  // Toolbar Find button toggles open and closed cleanly as well
  const findBtn = page.getByRole("button", { name: "Find", exact: true });
  await findBtn.click();
  await expect(findInput).toBeVisible();
  await findBtn.click();
  await expect(findInput).toBeHidden();

  // 5. Boolean Block Scanner: all 320 (>250) results render + Copy All works
  await page.keyboard.press(`${MOD}+Shift+f`);
  await expect(page.getByText("Boolean Block Scanner")).toBeVisible();
  await page.getByPlaceholder("Comma-separated terms, e.g. alpha, beta").fill("alpha");
  await expect(page.getByText("320 matching entries")).toBeVisible();
  await expect(page.getByText("#320", { exact: true })).toBeVisible();
  await expect(page.getByText("Showing first 250")).toHaveCount(0);

  await page.getByRole("button", { name: "Copy All" }).click();
  await expect(page.getByText("Copied All")).toBeVisible();

  // Scroll midway through scanner results, advance clock >15s, trigger window focus sync, and verify scroll position is preserved
  const scannerResults = page.getByTestId("scanner-results");
  await scannerResults.evaluate((el) => {
    el.scrollTop = 1400;
  });
  await expect
    .poll(() => scannerResults.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(1000);

  await page.evaluate(() => {
    const realNow = Date.now;
    Date.now = () => realNow() + 30_000;
    window.dispatchEvent(new Event("focus"));
    setTimeout(() => {
      Date.now = realNow;
    }, 500);
  });
  await page.waitForTimeout(300);
  await expect
    .poll(() => scannerResults.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(1000);

  // In-place edit inside Scanner: drag-out to backdrop, clicking backdrop while editing, and Escape must NOT close the popup
  await page.getByRole("button", { name: "Edit" }).nth(1).click();
  const cardTextarea = page.locator("textarea").first();
  await expect(cardTextarea).toBeVisible();

  const taBox = await cardTextarea.boundingBox();
  if (taBox) {
    await page.mouse.move(taBox.x + 20, taBox.y + 10);
    await page.mouse.down();
    await page.mouse.move(5, 5);
    await page.mouse.up();
  }
  await page.mouse.click(5, 5);
  await expect(page.getByText("Boolean Block Scanner")).toBeVisible();
  await expect(cardTextarea).toBeVisible();

  // Escape inside textarea cancels only the card edit and keeps scanner open
  await cardTextarea.press("Escape");
  await expect(cardTextarea).toBeHidden();
  await expect(page.getByText("Boolean Block Scanner")).toBeVisible();

  // Re-open edit and save via Cmd/Ctrl+S
  await page.getByRole("button", { name: "Edit" }).nth(1).click();
  await expect(cardTextarea).toBeVisible();
  await cardTextarea.fill("alpha block-2 edited-in-place\nhttps://example.com/2");
  await cardTextarea.press(`${MOD}+s`);
  await expect(page.getByText('Saved block in "items.txt"')).toBeVisible();
  await expect(page.getByText("edited-in-place").first()).toBeVisible();
  await expect(page.getByText("Boolean Block Scanner")).toBeVisible();

  // In-place delete removes the entry cleanly
  await page.getByRole("button", { name: "Edit" }).nth(2).click();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Confirm Delete" }).click();
  await expect(page.getByText('Deleted block from "items.txt"')).toBeVisible();
  await expect(page.getByText("319 matching entries")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(page.getByText("Boolean Block Scanner")).toBeHidden();
  await expect(page.locator(".cm-content")).toContainText("edited-in-place");

  // 6. Edit note and save -> verify Activity History (Cmd/Ctrl+Shift+A) & Time Machine Diff
  await cmContent.click();
  await page.keyboard.press(process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.type("brand-new-added-line");
  await page.keyboard.press(`${MOD}+s`);
  await expect(page.getByText('Saved "items.txt"')).toBeVisible();

  await page.keyboard.press(`${MOD}+Shift+a`);
  await expect(page.getByRole("button", { name: "Recent Activity", exact: true })).toBeVisible();
  await expect(page.getByText("brand-new-added-line").first()).toBeVisible();

  await page.getByRole("button", { name: "Inspect diff" }).first().click();
  await expect(page.getByRole("button", { name: "This Note", exact: true })).toBeVisible();
  await page.getByRole("button", { name: /\(Latest\)/ }).click();
  await expect(page.getByText("brand-new-added-line").first()).toBeVisible();
  await page.keyboard.press("Escape");

  // 7. Rotate master password -> verify both Activity History and old Time Machine revisions stay decryptable
  await page.getByTitle("Settings, Password & Account").click();
  await page.getByPlaceholder("Current master password").fill(pass1);
  await page.getByPlaceholder("New master password").fill(pass2);
  await page.getByPlaceholder("Confirm new password").fill(pass2);
  await page.getByRole("button", { name: "Update Password" }).click();
  await expect(
    page.getByText("Password updated, all notes re-encrypted, and other sessions signed out!")
  ).toBeVisible();
  await page.locator("div.fixed").getByRole("button").first().click();

  await page.keyboard.press(`${MOD}+Shift+a`);
  await expect(page.getByText("brand-new-added-line").first()).toBeVisible();
  await page.getByRole("button", { name: "This Note", exact: true }).click();
  // Verify pre-rotation v4 snapshot (with diff against v3) is still decryptable under new password
  await page.getByRole("button", { name: /^v4\b/ }).click();
  await expect(page.getByText("brand-new-added-line").first()).toBeVisible();
});
