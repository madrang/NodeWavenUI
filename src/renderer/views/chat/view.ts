/**
 * The chat view of the workspace shell. The markup lives in the view folder as `template.html`
 * with `${token}` placeholders, and the styles live beside it as `styles.css`; this module
 * loads both, resolves the placeholders against the loaded dictionary, and mounts the content
 * into the chat column the shell holds. The shell keeps the column element and its resize
 * handle, because the column layout belongs to the frame; everything inside belongs to the
 * view. The boot awaits this mount before the handoff arrives, so every id the app wiring
 * reads exists by then.
 */

import { requireElement } from '../../dom.js';
import { localizeHTML } from '../../locale/index.js';
import { adoptStyles, loadTemplate } from '../../ui/template.js';

/**
 * Applies the wrap setting of the workspace to the document. With the wrap off, the body carries
 * `card-no-wrap`: the card of a permission request keeps each long line on one row and pans
 * sideways, instead of breaking the line inside its row.
 *
 * @param wrap True when the cards break a long line inside its row.
 */
export function applyCardWrap(wrap: boolean): void {
  document.body.classList.toggle('card-no-wrap', !wrap);
}

/**
 * Mounts the chat view into the chat column of the workspace shell.
 *
 * @throws Error when an asset fails to load.
 */
export async function mountChatView(): Promise<void> {
  const column = requireElement<HTMLElement>('#chat-column');
  await Promise.all([
    loadTemplate('views/chat/template.html'),
    // The shared chat card sheet adopts first, so the view sheet wins a tie against it.
    adoptStyles('chat-cards/styles.css').then(() => adoptStyles('views/chat/styles.css')),
  ]).then(async ([template]) => {
    localizeHTML(template.content);
    column.append(template.content);
  });
}
