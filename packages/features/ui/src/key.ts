const VIRTUAL_PREFIX = "Ui:";

/**
 * The control that on-screen buttons press: bind it next to the physical ones, then `action="jump"` on a
 * `Button` drives the same action.
 *
 *     jump: button({ keys: ["Space", uiKey("jump")], gamepadButtons: [0] })
 */
export const uiKey = (action: string): string => VIRTUAL_PREFIX + action;
