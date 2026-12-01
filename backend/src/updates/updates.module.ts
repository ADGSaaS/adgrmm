import { Module } from "@nestjs/common";
import { AuditModule } from "../audit/audit.module";
import { SmtpModule } from "../smtp/smtp.module";
import { StorageModule } from "../storage/storage.module";
import { TemplatesModule } from "../templates/templates.module";
import { HumanSessionGuard } from "../auth/human-session.guard";
import { UpdatesController } from "./updates.controller";
import { UpdatesService } from "./updates.service";

@Module({
    imports: [StorageModule, SmtpModule, TemplatesModule, AuditModule],
    controllers: [UpdatesController],
    providers: [UpdatesService, HumanSessionGuard],
    exports: [UpdatesService],
})
export class UpdatesModule { }
