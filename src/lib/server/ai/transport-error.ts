/**
 * Marker for errors raised by the CLI drivers themselves — spawn failures,
 * non-zero exits, timeouts, provider 429/503s. The drivers already retry
 * these before throwing, so outer retry layers must not re-drive them.
 *
 * A typed marker instead of message matching: validation errors embed
 * model-generated content in their messages, and that content can contain
 * phrases like "exit code" or "timed out" — string sniffing would
 * misclassify them and silently skip a retry the attempt was entitled to.
 */
export function markCliTransportError<E>(error: E): E {
	if (error && typeof error === "object") {
		(error as { cliTransport?: boolean }).cliTransport = true;
	}
	return error;
}

export function isCliTransportError(error: unknown): boolean {
	return (
		error instanceof Error && (error as Error & { cliTransport?: boolean }).cliTransport === true
	);
}
