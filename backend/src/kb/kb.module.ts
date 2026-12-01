import { Module, forwardRef } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { StorageModule } from "../storage/storage.module";
import { TicketsModule } from "../tickets/tickets.module";
import { KbController } from "./kb.controller";
import { KbImportController } from "./kb-import.controller";
import { KbImportService } from "./kb-import.service";
import { KbService } from "./kb.service";

@Module({
    imports: [AuthModule, StorageModule, forwardRef(() => TicketsModule)],
    controllers: [KbController, KbImportController],
    providers: [KbService, KbImportService],
    exports: [KbService],
})
export class KbModule { }
