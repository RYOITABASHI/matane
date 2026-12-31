declare module 'expo-document-picker' {
  export function getDocumentAsync(options?: { multiple?: boolean; copyToCacheDirectory?: boolean; type?: string | string[] }): Promise<{ canceled: boolean; assets: { uri: string; name: string; mimeType?: string }[] }>;
}
