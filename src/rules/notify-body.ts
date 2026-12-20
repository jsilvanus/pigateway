/** The pinotify POST /api/v1/notify body for a rule notification: email, `body` goes in `text` (max 1000), subject max 200. */
export function pinotifyBody(contact: string, subject: string, body: string) {
  return { channel: "email", contact, subject: subject.slice(0, 200), text: body.slice(0, 1000), trigger: "rule" } as const;
}
