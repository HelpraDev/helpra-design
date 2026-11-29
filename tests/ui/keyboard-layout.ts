import { expect, type Locator } from "@playwright/test";

export async function switchKeyboardLayout(field: Locator): Promise<void> {
  for (const combo of ["Meta+Space", "Alt+Shift", "Control+Shift"]) await field.press(combo);
  await field.evaluate(element => {
    window.dispatchEvent(new Event("blur"));
    element.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  });
  await expect(field).toBeFocused();
}
