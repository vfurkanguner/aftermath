export type IosDevice = { udid: string; name: string; state?: string };
export declare const IOS_DEVICE_PREFIX: string;
export declare function ownerPidOf(name: string): number | null;
export declare function iosDeviceName(pid: number, hex8: string): string;
export declare function staleIosDevices<T extends IosDevice>(devices: T[], alive?: (pid: number) => boolean): T[];
export declare function defaultSetDevices(): IosDevice[];
export declare function destroyIosDevice(device: IosDevice): void;
export declare function sweepStaleIosDevices(): { swept: number; kept: number };
