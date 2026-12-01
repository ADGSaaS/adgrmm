import { Global, Module } from "@nestjs/common";
import { StorageModule } from "../storage/storage.module";
import { InternalNetworkAccessController, NetworkAccessController } from "./network-access.controller";
import { NetworkAccessService } from "./network-access.service";

/** Global so the gateways that share a socket with the browser (remote console) can ask it too. */
@Global()
@Module({
    imports: [StorageModule],
    controllers: [NetworkAccessController, InternalNetworkAccessController],
    providers: [NetworkAccessService],
    exports: [NetworkAccessService],
})
export class NetworkAccessModule { }
