// backend/src/agents/dto/update-agent-facts.dto.ts
import { Transform } from "class-transformer";
import { IsIn, IsObject, IsOptional, IsString, MaxLength } from "class-validator";

/** A heartbeat with a name that is a little too long must still count as a check-in, so over-long text is cut rather than refused. */
const cut = (max: number) => Transform(({ value }) => (typeof value === "string" ? value.slice(0, max) : value));

export class UpdateAgentFactsDto {
    @IsOptional()
    @IsIn(["windows", "linux", "macos"])
    os?: "windows" | "linux" | "macos";

    @IsOptional()
    @IsIn(["x64", "arm64", "x86"])
    arch?: "x64" | "arm64" | "x86";

    @IsOptional()
    @cut(100)
    @IsString()
    @MaxLength(100)
    hostname?: string;

    @IsOptional()
    @cut(50)
    @IsString()
    @MaxLength(50)
    version?: string;

    @IsOptional()
    @cut(100)
    @IsString()
    @MaxLength(100)
    primaryIp?: string;

    @IsOptional()
    @cut(200)
    @IsString()
    @MaxLength(200)
    user?: string;

    @IsOptional()
    @cut(200)
    @IsString()
    @MaxLength(200)
    loggedInUser?: string;

    // ✅ allow agent to send a device summary blob
    @IsOptional()
    @IsObject()
    facts?: Record<string, any>;

    // What the agent says about itself (session state, lateness, failures); cleaned before it is stored
    @IsOptional()
    @IsObject()
    agentHealth?: Record<string, any>;
}
