import { createContext, useContext } from "react";

import type { CodeLspBridge } from "./lspBridge";

const CodeBridgeContext = createContext<CodeLspBridge | null>(null);

export const CodeBridgeProvider = CodeBridgeContext.Provider;

export function useCodeBridge(): CodeLspBridge {
  const bridge = useContext(CodeBridgeContext);
  if (bridge === null) {
    throw new Error("[editor] useCodeBridge must be called inside CodeBridgeProvider");
  }
  return bridge;
}

export function useOptionalCodeBridge(): CodeLspBridge | null {
  return useContext(CodeBridgeContext);
}
