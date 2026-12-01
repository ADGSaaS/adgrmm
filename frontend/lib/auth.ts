// app/lib/auth.ts
export async function getMe() {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_BASE}/api/auth/me`, {
        credentials: 'include',
    });
    return res.json() as Promise<{ user: null | { id: string; email: string; name: string; role: string } }>;
}
export async function logout() {
    const res = await fetch(`${process.env.NEXT_PUBLIC_API_BASE}/api/auth/logout`, { method: 'POST', credentials: 'include' });
    // Single sign-on: the address to continue to when signing out here also signs out at the identity provider.
    const j = (await res.json().catch(() => null)) as { redirect?: unknown } | null;
    return typeof j?.redirect === 'string' ? j.redirect : null;
}
