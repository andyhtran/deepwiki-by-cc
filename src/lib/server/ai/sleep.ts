/**
 * Abort-aware sleep shared by the CLI drivers' retry loops. Resolves early
 * (never rejects) on abort — callers re-check the signal after waking.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) return Promise.resolve();
	return new Promise((resolve) => {
		const timeoutId = setTimeout(done, ms);
		const onAbort = () => {
			clearTimeout(timeoutId);
			done();
		};
		function done(): void {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}
