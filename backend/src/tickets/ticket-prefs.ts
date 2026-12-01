import { isCanonicalUuid } from "../common/agent-lookup.util";
import type { PrismaService } from "../storage/prisma.service";

/** True when the person chose to have "My tickets" include the tickets waiting for their teams. Off until they choose. */
export async function mineIncludesGroups(prisma: Pick<PrismaService, "ticket_user_prefs">, userId: string | null | undefined): Promise<boolean> {
    if (!userId || !isCanonicalUuid(userId)) return false;
    const row = await prisma.ticket_user_prefs.findUnique({ where: { user_id: userId }, select: { mine_includes_groups: true } });
    return row?.mine_includes_groups === true;
}
