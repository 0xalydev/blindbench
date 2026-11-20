import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { get, type SiteConfig } from "./api";

const CfgCtx = createContext<SiteConfig | null>(null);
export function ConfigProvider({ children }: { children: ReactNode }) {
  const [cfg, setCfg] = useState<SiteConfig | null>(null);
  useEffect(() => { get<SiteConfig>("/config").then(setCfg).catch(() => setCfg(null)); }, []);
  return <CfgCtx.Provider value={cfg}>{children}</CfgCtx.Provider>;
}
export const useConfig = () => useContext(CfgCtx);

interface Toast { id: number; text: ReactNode; err?: boolean }
const ToastCtx = createContext<(text: ReactNode, err?: boolean) => void>(() => {});
export function ToastProvider({ children }: { children: ReactNode }) {
  const [list, setList] = useState<Toast[]>([]);
  const push = useCallback((text: ReactNode, err = false) => {
    const id = Date.now() + Math.random();
    setList((l) => [...l, { id, text, err }]);
    setTimeout(() => setList((l) => l.filter((t) => t.id !== id)), err ? 9000 : 7000);
  }, []);
  return (
    <ToastCtx.Provider value={push}>
      {children}
      <div className="toasts">{list.map((t) => <div key={t.id} className={`toast${t.err ? " err" : ""}`}>{t.text}</div>)}</div>
    </ToastCtx.Provider>
  );
}
export const useToast = () => useContext(ToastCtx);
