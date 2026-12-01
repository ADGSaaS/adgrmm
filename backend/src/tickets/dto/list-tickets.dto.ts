import { IsIn, IsInt, IsOptional, IsString, IsUUID, Max, MaxLength, Min } from "class-validator";
import { Type } from "class-transformer";

export class ListTicketsQuery {
  @IsOptional()
  @IsUUID()
  organizationId?: string;

  // Legacy alias
  @IsOptional()
  @IsUUID()
  customerId?: string;

  @IsOptional()
  @IsIn(["open", "in_progress", "pending", "resolved", "closed"])
  status?: "open" | "in_progress" | "pending" | "resolved" | "closed";

  @IsOptional()
  @IsIn(["low", "medium", "high", "urgent"])
  priority?: "low" | "medium" | "high" | "urgent";

  @IsOptional()
  @IsString()
  search?: string;

  /** Only tickets that have this device on them. */
  @IsOptional()
  @IsUUID()
  deviceId?: string;

  /** Only tickets this customer contact asked for. */
  @IsOptional()
  @IsUUID()
  contactId?: string;

  /** Only tickets a recurring schedule opened. */
  @IsOptional()
  @IsUUID()
  recurringId?: string;

  /** Only tickets in this queue, or "none" for tickets in no queue. */
  @IsOptional()
  @IsString()
  queueId?: string;

  /** "me", "unassigned" or a person's id. */
  @IsOptional()
  @IsString()
  assignee?: string;

  /** The team a ticket was handed to: "mine" (any of my groups), "none", or a group's id. With assignee=unassigned: still waiting in that team. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  group?: string;

  /** "all": tickets that have every one of the tags; otherwise any of them. */
  @IsOptional()
  @IsString()
  @MaxLength(5)
  tagMatch?: string;

  /** Only tickets whose SLA is: breached, warning, at_risk (either), paused, ok or none. */
  @IsOptional()
  @IsString()
  sla?: string;

  /** Several statuses at once, separated by commas. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  statuses?: string;

  /** Several priorities at once, separated by commas. */
  @IsOptional()
  @IsString()
  @MaxLength(120)
  priorities?: string;

  /** Only tickets for this customer. */
  @IsOptional()
  @IsUUID()
  clientId?: string;

  /** Only tickets with one of these tags, separated by commas. */
  @IsOptional()
  @IsString()
  @MaxLength(500)
  tags?: string;

  /** A date range, as YYYY-MM-DD or a timestamp. */
  @IsOptional()
  @IsString()
  @MaxLength(40)
  createdFrom?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  createdTo?: string;

  /** Which date the range is about: created (default) or updated. */
  @IsOptional()
  @IsString()
  @MaxLength(10)
  dateField?: string;

  /** Only tickets that were escalated above the first level. */
  @IsOptional()
  @IsString()
  @MaxLength(5)
  escalated?: string;

  /** Only tickets at this escalation level. */
  @IsOptional()
  @IsString()
  @MaxLength(2)
  level?: string;

  /** created (default), updated, priority or sla_due (the soonest due time first). */
  @IsOptional()
  @IsString()
  sort?: string;

  @IsOptional()
  @IsIn(["asc", "desc"])
  dir?: "asc" | "desc";

  /** Only tickets whose custom field with this key has the value in customValue. */
  @IsOptional()
  @IsString()
  customField?: string;

  @IsOptional()
  @IsString()
  customValue?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(200)
  pageSize?: number = 25;
}
