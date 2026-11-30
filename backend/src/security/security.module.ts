// backend/src/security/security.module.ts
import { Module, forwardRef } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { AccessModule } from "../access/access.module";
import { JobsModule } from "../jobs/jobs.module";
import { PoliciesModule } from "../policies/policies.module";
import { DeviceSecurityController, SecurityFleetController } from "./security.controller";
import { SecurityService } from "./security.service";
import { SecurityAutomationService } from "./security-automation.service";
import { SecurityFleetService } from "./security-fleet.service";
import { SecurityProfileService } from "./profiles/profile.service";
import { DeviceSecurityProfileController, SecurityProfileAssignmentsController, SecurityProfilesController } from "./profiles/profile.controller";

@Module({
    imports: [StorageModule, AccessModule, PoliciesModule, forwardRef(() => JobsModule)],
    controllers: [DeviceSecurityController, SecurityFleetController, SecurityProfilesController, SecurityProfileAssignmentsController, DeviceSecurityProfileController],
    providers: [SecurityService, SecurityAutomationService, SecurityFleetService, SecurityProfileService],
    exports: [SecurityService, SecurityAutomationService, SecurityFleetService],
})
export class SecurityModule { }
