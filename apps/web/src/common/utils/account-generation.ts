let generation = 0;

export function startNewAccount() {
  generation += 1;
}

export function watchAccount() {
  const at = generation;
  return () => at !== generation;
}
