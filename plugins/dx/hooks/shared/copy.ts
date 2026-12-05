import type { EngineInterface, RenderSurface } from 'claude-code'
import { errorText } from './format'

// `text` on the clipboard of `surface`: whether it took. Why not is said in
// a toast.
export async function copyText($: EngineInterface, text: string, surface: RenderSurface): Promise<boolean> {
  const copied = await $.ui.copy({ text, surface }).catch((error: unknown) => ({ isCopied: false as const, reason: errorText(error) }))
  if (!copied.isCopied) $.ui.toast(`dx : copie impossible (${copied.reason})`)
  return copied.isCopied
}
