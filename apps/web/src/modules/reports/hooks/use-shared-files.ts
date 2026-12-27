import { useNavigate, useSearch } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { takeSharedFiles } from "../config/shared-files";

/**
 * Adds the files another app shared to MediWise, once, and removes `shared` from the URL.
 *
 * @remarks
 * The ref stops the StrictMode second effect from reading the cache again before the first read deletes it.
 * Dismissing the read warning preserves the count of files added from the share.
 */
export function useSharedFiles(add: (files: File[]) => void) {
  const { shared } = useSearch({ from: "/_app/reports/upload" });
  const navigate = useNavigate();
  const [count, setCount] = useState(0);
  const [unreadable, setUnreadable] = useState(false);
  const taken = useRef(false);

  useEffect(() => {
    if (!shared || taken.current) return;
    taken.current = true;
    void takeSharedFiles().then(({ files, unreadable }) => {
      add(files);
      setCount(files.length);
      setUnreadable(unreadable);
      void navigate({ to: "/reports/upload", search: {}, replace: true });
    });
  }, [shared, add, navigate]);

  return { count, unreadable, dismiss: () => setUnreadable(false) };
}
