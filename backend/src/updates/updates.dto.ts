// backend/src/updates/updates.dto.ts
// Every accepted field is declared: production runs the ValidationPipe with forbidNonWhitelisted.
import { IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, Min } from "class-validator";

export class UpgradeDto {
    /** The release to install: x.y.z. It must be the newest stable release this server found. */
    @IsString() @Matches(/^[0-9]+\.[0-9]+\.[0-9]+$/, { message: "version must look like 1.2.3" })
    version!: string;
}

export class DismissDto {
    @IsString() @Matches(/^[0-9]+\.[0-9]+\.[0-9]+$/, { message: "version must look like 1.2.3" })
    version!: string;
}

export class UpdateSettingsDto {
    @IsOptional() @IsBoolean() checkEnabled?: boolean;
    @IsOptional() @IsBoolean() autoUpgrade?: boolean;
    @IsOptional() @IsIn(["patch", "minor", "all"]) autoScope?: "patch" | "minor" | "all";
    @IsOptional() @IsInt() @Min(0) @Max(23) windowStartHour?: number;
    @IsOptional() @IsInt() @Min(0) @Max(23) windowEndHour?: number;
    @IsOptional() @IsArray() @IsInt({ each: true }) @Min(0, { each: true }) @Max(6, { each: true }) windowDays?: number[];
}
