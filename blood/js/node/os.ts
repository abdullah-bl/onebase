import { native } from "../native";
export const tmpdir = () => native.env().TMPDIR ?? "/tmp";
export const availableParallelism = () => 1;
export const cpus = () => [];
export const hostname = () => native.env().HOSTNAME ?? "localhost";
export const EOL = "\n";
export default { tmpdir, availableParallelism, cpus, hostname, EOL };
