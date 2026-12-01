// When the server refuses a request because the identity provider ended the person's sign-in, the sign-in page should say so.
// Returns the reason to put on the sign-in page address, or null when the refusal was for another reason.
export async function sessionEndedReason(res: Response): Promise<"idp" | null> {
    if (res.status !== 401) return null;
    const body = (await res.clone().json().catch(() => null)) as { code?: unknown } | null;
    return body?.code === "idp_session_ended" ? "idp" : null;
}
