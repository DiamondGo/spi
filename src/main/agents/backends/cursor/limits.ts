/** A per-turn resource guard tripped. The owned run must be stopped, but the chat/session stays usable:
 * unlike a malformed/mismatched stream this is not evidence of a corrupt or foreign producer.
 */
export class CursorLimitError extends Error {
  constructor(readonly limit: string) { super(limit); this.name = 'CursorLimitError' }
}
export const CURSOR_STREAM_LIMIT = 64 * 1024 * 1024
export const CURSOR_TOOL_CALL_LIMIT = 1024
