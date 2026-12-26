import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { takeSharedFiles } from "../config/shared-files";

/**
 * Holds shared files for confirmation because another person may have signed in.
 *
 * @remarks
 * StrictMode runs the effect twice. The first read clears the cache, so the second run
 * must reuse that read to avoid losing the shared files.
 */
export function useSharedFiles(add: (files: File[]) => void) {
  const { shared } = useSearch({ from: "/_app/reports/upload" });
  const navigate = useNavigate();
  const [pending, setPending] = useState<File[]>([]);
  const [count, setCount] = useState(0);
  const read = useRef<Promise<File[]> | null>(null);

  useEffect(() => {
    if (!shared) return;
    let active = true;
    read.current ??= takeSharedFiles();
    void read.current.then((files) => {
      if (!active) return;
      read.current = null;
      setPending(files);
      setCount(0);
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

  return { pending, count, confirm, discard: () => setPending([]) };
}
