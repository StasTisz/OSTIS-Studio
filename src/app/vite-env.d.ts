/// <reference types="vite/client" />

declare module '*.gwf?url' {
  const src: string;
  export default src;
}

declare module '*.scs?url' {
  const src: string;
  export default src;
}
