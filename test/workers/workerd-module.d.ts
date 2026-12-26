/** The `workerd` package ships no types; its default export is the binary's path. */
declare module "workerd" {
  const path: string;
  export default path;
}
