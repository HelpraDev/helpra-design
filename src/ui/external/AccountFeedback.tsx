import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { accountError, useAccountText } from "./account-copy.js";
import { Toast } from "../Toaster.js";

const FeedbackContext = createContext<((error: unknown) => void) | undefined>(undefined);

export function AccountFeedback({ children }: { children: ReactNode }) {
  const text = useAccountText();
  const [notice, setNotice] = useState<{ error: unknown }>();
  const [visible, setVisible] = useState(false);
  const report = useCallback((error: unknown) => { setNotice({ error }); setVisible(true); }, []);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setVisible(false), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  return <FeedbackContext value={report}>{children}
    <Toast open={visible} className="account-toast" role="status" tone="error">{notice && accountError(notice.error, text)}</Toast>
  </FeedbackContext>;
}

export function useAccountFeedback() {
  return useContext(FeedbackContext);
}
