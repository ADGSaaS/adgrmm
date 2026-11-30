// backend/src/api-keys/api-keys.module.ts
import { Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { AccessModule } from "../access/access.module";
import { AuditModule } from "../audit/audit.module";
import { AutomationModule } from "../automation/automation.module";
import { HumanSessionGuard } from "../auth/human-session.guard";
import { ApiKeysService } from "./api-keys.service";
import { AdminApiKeysController, MyApiKeysController } from "./api-keys.controller";
import { ApiV1Controller } from "./api-v1.controller";
import { ApiKeyGuard, ApiV1AuditInterceptor } from "./api-v1.http";

/** Per-user API keys, and the versioned public API (/api/v1) they open. */
@Module({
    imports: [StorageModule, AccessModule, AuditModule, AutomationModule],
    controllers: [MyApiKeysController, AdminApiKeysController, ApiV1Controller],
    providers: [ApiKeysService, ApiKeyGuard, ApiV1AuditInterceptor, HumanSessionGuard],
    exports: [ApiKeysService],
})
export class ApiKeysModule { }
