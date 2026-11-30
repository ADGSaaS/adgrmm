import { TemplatesModule } from "../templates/templates.module";
import { Module } from "@nestjs/common";

import { BackupsController } from "./backups.controller";
import { BackupsService } from "./backups.service";
import { CronPreviewService } from "./cron-preview.service";
import { SchedulerService } from "./scheduler.service";
import { WorkerService } from "./worker.service";
import { RestoreWorkerService } from "./restore-worker.service";
import { NotifierService } from "./notifier.service";

import { StorageModule } from "../storage/storage.module";
import { SmtpModule } from "../smtp/smtp.module";

@Module({
    imports: [
        TemplatesModule,
        StorageModule, // ✅ PrismaService + OrganizationContextService
        SmtpModule,    // ✅ if NotifierService uses SmtpService
    ],
    controllers: [BackupsController],
    providers: [
        BackupsService,
        CronPreviewService,
        SchedulerService,
        WorkerService,
        RestoreWorkerService,
        NotifierService,
    ],
    exports: [BackupsService, RestoreWorkerService, NotifierService],
})
export class BackupsModule { }
