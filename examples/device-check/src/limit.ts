/** Seconds for a file to load, or for music to start or change. */
export const HOST_LIMIT = 15;

/**
 * Hosts have calls that never answer, and the checks after them have to run. Put it around the call itself: what follows
 * a late answer would disturb them.
 */
export async function within<T>(seconds: number, answer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${seconds} s`)), seconds * 1000);
  });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}
