/**
 * server SEA / Docker bundle 共用的 esbuild external 列表。
 *
 * build-exe.mjs（桌面 SEA）与 build-server-bundle.mjs（Docker 镜像）必须用同一份：
 * 两边不一致时，同一个依赖会在一条流水线上内联、另一条上外置，产物行为悄悄分叉。
 *
 * 除 node:* 外只外置「可选依赖」——它们只在特定代码路径里被 require，本应用走不到，
 * 但 esbuild 会做静态解析，解析不到就整个 bundle 构建失败。
 *   - unzipper 0.12 的 Open.s3_v3 里有 require('@aws-sdk/client-s3')，仅为读取 S3 上的
 *     远端 zip 而存在；本应用只用 unzip.Parse 解本地流（exceljs 读 xlsx），永不触达，
 *     所以外置即可，无需真的安装 @aws-sdk/client-s3。
 */
export const serverBundleExternal = ['node:*', '@aws-sdk/client-s3'];
