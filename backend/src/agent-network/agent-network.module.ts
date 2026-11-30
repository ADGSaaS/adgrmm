import { Global, Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { AgentNetworkController } from "./agent-network.controller";
import { AgentNetworkService } from "./agent-network.service";

/** Global so the gateways that share a socket with the browser (remote console) can ask it too. */
@Global()
@Module({
    imports: [StorageModule],
    controllers: [AgentNetworkController],
    providers: [AgentNetworkService],
    exports: [AgentNetworkService],
})
export class AgentNetworkModule { }
