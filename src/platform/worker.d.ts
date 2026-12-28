/** A file of the plugin as the text of a program that a worker runs. `esbuild.config.mjs` puts it there. */
declare module "worker:*" {
  const code: string;
  export default code;
}
