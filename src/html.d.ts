declare module '*.html' {
  const content: string;
  export default content;
}
declare module '*.png' {
  const content: Uint8Array;
  export default content;
}
declare module '*.json' {
  const content: unknown;
  export default content;
}
declare module '*.txt' {
  const content: string;
  export default content;
}
