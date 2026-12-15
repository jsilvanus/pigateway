/**
 * Renders `{{time}}` and `{{rule}}` in a notify subject or body. Shared by the engine (sends) and the dry run (shows).
 * Unknown placeholders are left as written.
 */
export function renderTemplate(template: string, vars: Record<"time" | "rule", string>): string {
  return template.replace(/\{\{\s*(time|rule)\s*\}\}/g, (_match, key: "time" | "rule") => vars[key]);
}
