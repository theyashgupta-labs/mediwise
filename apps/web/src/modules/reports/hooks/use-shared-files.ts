import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { takeSharedFiles } from "../config/shared-files";

/**
 * Holds shared files for confirmation because another person may have signed in.
 *
 * @remarks
 * StrictMode replays the effect, so reuse the promise because the first read clears the cache.
 */
export function useSharedFiles(add: (files: File[]) => void) {
  const { shared } = useSearch({ from: "/_app/reports/upload" });
  const navigate = useNavigate();
  const [pending, setPending] = useState<File[]>([]);
  const [count, setCount] = useState(0);
  const [unreadable, setUnreadable] = useState(false);
  const read = useRef<ReturnType<typeof takeSharedFiles> | null>(null);

  useEffect(() => {
    if (!shared) return;
    let active = true;
    read.current ??= takeSharedFiles();
    void read.current.then(({ files, unreadable }) => {
      if (!active) return;
      read.current = null;
      setPending(files);
      setCount(0);
      setUnreadable(unreadable);
      void navigate({ to: "/reports/upload", search: {}, replace: true });
    });
    return () => {
      active = false;
    };
  }, [shared, navigate]);

  function confirm() {
    add(pending);
    setCount(pending.length);
    setPending([]);
  }

  return {
    pending,
    count,
    unreadable,
    confirm,
    discard: () => setPending([]),
    dismiss: () => setUnreadable(false),
  };
}
