import type { QueryClient } from "@tanstack/react-query";
import { ProblemError } from "./problem-error";

export async function dropTrendsList<T>(client: QueryClient, load: Promise<T>) {
  const removeLists = () =>
    client.removeQueries({
      queryKey: ["trends"],
      predicate: (query) => query.queryKey.length === 2,
    });

  try {
    const value = await load;
    if (value === null) removeLists();
    return value;
  } catch (error) {
    if (error instanceof ProblemError && error.status < 500 && error.status !== 408) removeLists();
    throw error;
  }
}
