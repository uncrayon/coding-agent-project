export type NativeSettingsPage = "connections" | "computer" | "access";

export async function openDesktopSettings(page: NativeSettingsPage = "connections"): Promise<void> {
  const response = await fetch("/desktop/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ page }) });
  if (!response.ok) throw new Error("Could not open Settings. Try again or use Settings in the app menu.");
}
