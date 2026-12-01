import { TemplatesModule } from "../templates/templates.module";
import { Module } from "@nestjs/common";
import { TicketsController } from "./tickets.controller";
import { TicketsService } from "./tickets.service";

import { AuthModule } from "../auth/auth.module";
import { StorageModule } from "../storage/storage.module";
import { CannedResponsesService } from "./canned-responses.service";
import { AdminTicketingController } from "./admin-ticketing.controller";
import { TicketTimeController } from "./ticket-time.controller";
import { TicketTimeService } from "./ticket-time.service";
import { SupportMailboxModule } from "../support-mailbox/support-mailbox.module";
import { CustomersModule } from "../customers/customers.module";
import { WebhooksModule } from "../webhooks/webhooks.module";
import { TicketCustomFieldsController } from "./ticket-custom-fields.controller";
import { AccessModule } from "../access/access.module";
import { ServiceDeskModule } from "../service-desk/service-desk.module";
import { TicketLinksController } from "./ticket-links.controller";
import { TicketDevicesService } from "./ticket-devices";
import { TicketContactsService } from "./ticket-contacts";
import { EscalationController } from "./escalation.controller";
import { EscalationService } from "./escalation.service";
import { TicketViewsController } from "./ticket-views.controller";
import { TicketViewsService } from "./ticket-views.service";
import { PeopleController } from "./people.controller";
import { PeopleService } from "./people.service";
import { SmtpModule } from "../smtp/smtp.module";
import { TicketGroupsService } from "./ticket-groups.service";
import { TicketTagsService } from "./ticket-tags.service";
import { TicketTagsController, TicketTeamsController } from "./ticket-teams.controller";

@Module({
  imports: [TemplatesModule, AuthModule, StorageModule, SupportMailboxModule, CustomersModule, WebhooksModule, AccessModule, ServiceDeskModule, SmtpModule],
  controllers: [TicketsController, AdminTicketingController, TicketTimeController, TicketCustomFieldsController, TicketLinksController, EscalationController, TicketViewsController, PeopleController, TicketTeamsController, TicketTagsController],
  providers: [TicketsService, CannedResponsesService, TicketTimeService, TicketDevicesService, TicketContactsService, EscalationService, TicketViewsService, PeopleService, TicketGroupsService, TicketTagsService],
  exports: [TicketsService, TicketGroupsService, TicketTagsService, CannedResponsesService, TicketTimeService, TicketDevicesService, TicketContactsService, EscalationService, PeopleService],
})
export class TicketsModule { }
