export interface MouseNavigationHandlers {
  back(): void;
  forward(): void;
  isBlocked?: () => boolean;
}

type MouseNavButton = 3 | 4;

function isMouseNavButton(button: number): button is MouseNavButton {
  return button === 3 || button === 4;
}

/**
 * Intercepts mouse side buttons (`button === 3` back, `button === 4` forward) in the capture phase
 * across `mousedown`, `mouseup`, and `auxclick` so browsers and WebViews never trigger native page
 * navigation, while dispatching editor navigation once on a matching `mouseup`.
 */
export function bindMouseNavigation(page: Document, handlers: MouseNavigationHandlers): () => void {
  let armedButton: MouseNavButton | null = null;

  const onMouseDown = (event: MouseEvent) => {
    if (!isMouseNavButton(event.button)) {
      armedButton = null;
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    armedButton = event.button;
  };

  const onMouseUp = (event: MouseEvent) => {
    if (!isMouseNavButton(event.button)) {
      armedButton = null;
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const matched = armedButton === event.button;
    armedButton = null;
    if (!matched || handlers.isBlocked?.()) return;
    if (event.button === 3) {
      handlers.back();
    } else {
      handlers.forward();
    }
  };

  const onAuxClick = (event: MouseEvent) => {
    if (!isMouseNavButton(event.button)) return;
    event.preventDefault();
    event.stopPropagation();
  };

  const onBlur = () => {
    armedButton = null;
  };

  const onVisibilityChange = () => {
    if (page.hidden) armedButton = null;
  };

  const captureOptions = { capture: true } as const;
  page.addEventListener("mousedown", onMouseDown, captureOptions);
  page.addEventListener("mouseup", onMouseUp, captureOptions);
  page.addEventListener("auxclick", onAuxClick, captureOptions);
  page.addEventListener("blur", onBlur);
  page.addEventListener("visibilitychange", onVisibilityChange);
  const win = page.defaultView;
  win?.addEventListener("blur", onBlur);

  return () => {
    armedButton = null;
    page.removeEventListener("mousedown", onMouseDown, captureOptions);
    page.removeEventListener("mouseup", onMouseUp, captureOptions);
    page.removeEventListener("auxclick", onAuxClick, captureOptions);
    page.removeEventListener("blur", onBlur);
    page.removeEventListener("visibilitychange", onVisibilityChange);
    win?.removeEventListener("blur", onBlur);
  };
}
