import { common, Want } from '@kit.AbilityKit';
import { preferences } from '@kit.ArkData';
import { BusinessError } from '@kit.BasicServicesKit';
import { fileIo as fs, picker } from '@kit.CoreFileKit';
import { http } from '@kit.NetworkKit';
import { webview } from '@kit.ArkWeb';
import { hilog } from '@kit.PerformanceAnalysisKit';

const DOMAIN = 0x0000;
const TAG = 'IcppWorkbench';
const PREFS_NAME = 'icpc_workbench';
const KEY_SERVER_URL = 'serverUrl';
const PRIMARY = '#7c5cff';
const PAGE_BG = '#f5f6fa';
const TEXT_MAIN = '#1f2330';
const TEXT_SUB = '#6b7280';

interface HealthResponse {
  ok?: boolean;
  version?: string;
  platforms?: string[];
}

interface DownloadRecord {
  name: string;
  path: string;
}

function normalizeServerUrl(input: string): string {
  let raw = input.trim();
  if (raw.length === 0) {
    return '';
  }
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    raw = 'http://' + raw;
  }
  if (!/^https?:\/\//i.test(raw)) {
    return '';
  }
  if (/\s/.test(raw)) {
    return '';
  }
  raw = raw.replace(/\/+$/, '');
  return raw;
}

function originOf(url: string): string {
  const schemeEnd = url.indexOf('://');
  if (schemeEnd < 0) {
    return '';
  }
  let end = url.length;
  const slash = url.indexOf('/', schemeEnd + 3);
  if (slash >= 0 && slash < end) {
    end = slash;
  }
  const query = url.indexOf('?', schemeEnd + 3);
  if (query >= 0 && query < end) {
    end = query;
  }
  const hash = url.indexOf('#', schemeEnd + 3);
  if (hash >= 0 && hash < end) {
    end = hash;
  }
  return url.substring(0, end).toLowerCase();
}

function safeFileName(name: string): string {
  const cleaned = name.replace(/[\\/:*?"<>|\r\n]/g, '_').trim();
  return cleaned.length > 0 ? cleaned : 'download.bin';
}

@Entry
@Component
struct Index {
  @State initialized: boolean = false;
  @State serverUrl: string = '';
  @State draftUrl: string = '';
  @State showSetup: boolean = true;
  @State testing: boolean = false;
  @State testMessage: string = '';
  @State testOk: boolean = false;
  @State webLoading: boolean = false;
  @State loadError: string = '';
  @State showAuth: boolean = false;
  @State authHost: string = '';
  @State authRealm: string = '';
  @State authUser: string = '';
  @State authPass: string = '';
  @State saving: boolean = false;

  private controller: webview.WebviewController = new webview.WebviewController();
  private downloadDelegate: webview.WebDownloadDelegate = new webview.WebDownloadDelegate();
  private pendingAuth: HttpAuthHandler | null = null;
  private downloads: Map<string, DownloadRecord> = new Map();
  private prefs: preferences.Preferences | null = null;

  aboutToAppear(): void {
    this.initDownloadDelegate();
    this.loadPreferences();
  }

  onBackPress(): boolean {
    if (this.showAuth) {
      this.cancelAuth();
      return true;
    }
    if (this.initialized && this.showSetup && this.serverUrl.length > 0) {
      this.enterWeb();
      return true;
    }
    if (this.initialized && !this.showSetup && this.serverUrl.length > 0) {
      try {
        if (this.controller.accessBackward()) {
          this.controller.backward();
          return true;
        }
      } catch (err) {
        hilog.warn(DOMAIN, TAG, 'web backward unavailable');
      }
    }
    return false;
  }

  private hostContext(): common.UIAbilityContext {
    return this.getUIContext().getHostContext() as common.UIAbilityContext;
  }

  private notify(message: string): void {
    try {
      this.getUIContext().getPromptAction().showToast({ message: message });
    } catch (err) {
      hilog.warn(DOMAIN, TAG, 'show toast failed: %{public}s', JSON.stringify(err));
    }
  }

  private loadPreferences(): void {
    try {
      const prefs = preferences.getPreferencesSync(this.hostContext(), { name: PREFS_NAME });
      this.prefs = prefs;
      const saved = prefs.getSync(KEY_SERVER_URL, '') as string;
      if (saved.length > 0) {
        this.serverUrl = saved;
        this.draftUrl = saved;
        this.showSetup = false;
      }
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'load preferences failed: %{public}s', JSON.stringify(err));
    } finally {
      this.initialized = true;
    }
  }

  private initDownloadDelegate(): void {
    this.downloadDelegate.onBeforeDownload((item: webview.WebDownloadItem) => {
      this.beginDownload(item);
    });
    this.downloadDelegate.onDownloadFinish((item: webview.WebDownloadItem) => {
      this.finishDownload(item);
    });
    this.downloadDelegate.onDownloadFailed((item: webview.WebDownloadItem) => {
      const record = this.downloads.get(item.getGuid());
      this.downloads.delete(item.getGuid());
      const name = record ? record.name : item.getSuggestedFileName();
      this.notify(`下载失败：${name}`);
    });
  }

  private beginDownload(item: webview.WebDownloadItem): void {
    try {
      const dir = this.hostContext().filesDir + '/downloads';
      if (!fs.accessSync(dir)) {
        fs.mkdirSync(dir, true);
      }
      const name = safeFileName(item.getSuggestedFileName());
      const path = `${dir}/${Date.now()}-${name}`;
      const record: DownloadRecord = { name: name, path: path };
      this.downloads.set(item.getGuid(), record);
      item.start(path);
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'begin download failed: %{public}s', JSON.stringify(err));
      item.cancel();
      this.notify('无法开始下载');
    }
  }

  private async finishDownload(item: webview.WebDownloadItem): Promise<void> {
    const guid = item.getGuid();
    const record = this.downloads.get(guid);
    this.downloads.delete(guid);
    if (!record) {
      return;
    }
    const path = record.path.length > 0 ? record.path : item.getFullPath();
    try {
      const savePicker = new picker.DocumentViewPicker(this.hostContext());
      const options = new picker.DocumentSaveOptions();
      options.newFileNames = [record.name];
      const uris = await savePicker.save(options);
      if (uris.length === 0) {
        try {
          fs.unlinkSync(path);
        } catch (cleanupErr) {
          hilog.warn(DOMAIN, TAG, 'cleanup cancelled download failed');
        }
        return;
      }
      const srcFile = fs.openSync(path, fs.OpenMode.READ_ONLY);
      const dstFile = fs.openSync(uris[0], fs.OpenMode.READ_WRITE | fs.OpenMode.CREATE | fs.OpenMode.TRUNC);
      fs.copyFileSync(srcFile.fd, dstFile.fd);
      fs.closeSync(srcFile);
      fs.closeSync(dstFile);
      try {
        fs.unlinkSync(path);
      } catch (cleanupErr) {
        hilog.warn(DOMAIN, TAG, 'cleanup downloaded temp file failed');
      }
      this.notify(`已保存：${record.name}`);
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'save download failed: %{public}s', JSON.stringify(err));
      this.notify(`下载完成，但未保存到所选位置：${record.name}`);
    }
  }

  private enterWeb(): void {
    this.controller = new webview.WebviewController();
    this.loadError = '';
    this.webLoading = true;
    this.showSetup = false;
  }

  private openSetup(): void {
    this.draftUrl = this.serverUrl;
    this.testMessage = '';
    this.testOk = false;
    this.showSetup = true;
  }

  private reloadPage(): void {
    this.loadError = '';
    this.webLoading = true;
    try {
      this.controller.loadUrl(this.serverUrl);
    } catch (err) {
      this.webLoading = false;
      hilog.warn(DOMAIN, TAG, 'reload failed: %{public}s', JSON.stringify(err));
    }
  }

  private handleNavigation(url: string): boolean {
    if (!/^https?:\/\//i.test(url)) {
      return false;
    }
    if (originOf(url) === originOf(this.serverUrl)) {
      return false;
    }
    this.openExternal(url);
    return true;
  }

  private handleWindowOpen(url: string): void {
    if (!/^https?:\/\//i.test(url)) {
      return;
    }
    if (originOf(url) === originOf(this.serverUrl)) {
      try {
        this.controller.loadUrl(url);
      } catch (err) {
        hilog.warn(DOMAIN, TAG, 'load popup url failed');
      }
      return;
    }
    this.openExternal(url);
  }

  private openExternal(url: string): void {
    const want: Want = {
      action: 'ohos.want.action.viewData',
      entities: ['entity.system.browsable'],
      uri: url,
    };
    this.hostContext().startAbility(want).catch((err: BusinessError) => {
      hilog.error(DOMAIN, TAG, 'open external failed: %{public}s', JSON.stringify(err));
      this.notify('无法打开外部链接');
    });
  }

  private pickFiles(selector: FileSelectorParam, result: FileSelectorResult): void {
    const options = new picker.DocumentSelectOptions();
    const mode = selector.getMode();
    if (mode === FileSelectorMode.FileOpenMultipleMode) {
      options.maxSelectNumber = 10;
    } else {
      options.maxSelectNumber = 1;
    }
    const documentPicker = new picker.DocumentViewPicker(this.hostContext());
    documentPicker.select(options).then((uris: Array<string>) => {
      result.handleFileList(uris);
    }).catch((err: BusinessError) => {
      hilog.error(DOMAIN, TAG, 'file picker failed: %{public}s', JSON.stringify(err));
      result.handleFileList([]);
    });
  }

  private confirmAuth(): void {
    const handler = this.pendingAuth;
    this.pendingAuth = null;
    this.showAuth = false;
    if (handler) {
      handler.confirm(this.authUser, this.authPass);
    }
  }

  private cancelAuth(): void {
    const handler = this.pendingAuth;
    this.pendingAuth = null;
    this.showAuth = false;
    if (handler) {
      handler.cancel();
    }
  }

  private async testConnection(): Promise<void> {
    const normalized = normalizeServerUrl(this.draftUrl);
    if (normalized.length === 0) {
      this.testOk = false;
      this.testMessage = '请输入有效的服务地址（例如 http://192.168.1.100:3001）';
      return;
    }
    this.testing = true;
    this.testOk = false;
    this.testMessage = '正在连接…';
    const request = http.createHttp();
    try {
      const res = await request.request(normalized + '/api/health', {
        method: http.RequestMethod.GET,
        expectDataType: http.HttpDataType.STRING,
        connectTimeout: 6000,
        readTimeout: 6000,
        header: { 'Accept': 'application/json' },
      });
      if (res.responseCode === 200 && typeof res.result === 'string') {
        const data = JSON.parse(res.result) as HealthResponse;
        if (data.ok === true) {
          const version = data.version ? ` v${data.version}` : '';
          this.testOk = true;
          this.testMessage = `连接成功：ICPC 工作台${version}`;
        } else {
          this.testMessage = '该地址返回了异常响应，请确认是 ICPC 工作台服务';
        }
      } else if (res.responseCode === 401 || res.responseCode === 403) {
        this.testMessage = `服务需要认证（HTTP ${res.responseCode}），保存并连接后会弹出登录框`;
      } else {
        this.testMessage = `服务返回 HTTP ${res.responseCode}，请检查地址或反向代理`;
      }
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'test connection failed: %{public}s', JSON.stringify(err));
      this.testMessage = '无法连接：请检查地址、端口、网络以及服务是否已启动';
    } finally {
      request.destroy();
      this.testing = false;
    }
  }

  private async saveAndConnect(): Promise<void> {
    const normalized = normalizeServerUrl(this.draftUrl);
    if (normalized.length === 0) {
      this.testOk = false;
      this.testMessage = '请输入有效的服务地址（http:// 或 https://）';
      return;
    }
    this.saving = true;
    try {
      const prefs = this.prefs ? this.prefs : preferences.getPreferencesSync(this.hostContext(), { name: PREFS_NAME });
      this.prefs = prefs;
      prefs.putSync(KEY_SERVER_URL, normalized);
      await prefs.flush();
      this.draftUrl = normalized;
      this.serverUrl = normalized;
      this.testMessage = '';
      this.enterWeb();
    } catch (err) {
      hilog.error(DOMAIN, TAG, 'save server url failed: %{public}s', JSON.stringify(err));
      this.testOk = false;
      this.testMessage = '保存失败，请重试';
    } finally {
      this.saving = false;
    }
  }

  @Builder
  webViewBuilder() {
    Column() {
      Row() {
        Text('ICPC 备赛工作台')
          .fontSize(16)
          .fontWeight(FontWeight.Bold)
          .fontColor(TEXT_MAIN)
        Blank()
        Text('刷新')
          .fontSize(14)
          .fontColor(PRIMARY)
          .padding({ left: 12, right: 12, top: 8, bottom: 8 })
          .onClick(() => {
            this.reloadPage();
          })
        Text('服务器')
          .fontSize(14)
          .fontColor('#4b5563')
          .padding({ left: 10, right: 12, top: 8, bottom: 8 })
          .onClick(() => {
            this.openSetup();
          })
      }
      .width('100%')
      .height(46)
      .padding({ left: 16, right: 6 })
      .backgroundColor('#ffffff')
      .border({ width: { bottom: 1 }, color: '#e5e7eb' })

      Stack() {
        Web({ src: this.serverUrl, controller: this.controller })
          .width('100%')
          .height('100%')
          .backgroundColor('#ffffff')
          .domStorageAccess(true)
          .javaScriptAccess(true)
          .databaseAccess(true)
          .fileAccess(true)
          .multiWindowAccess(true)
          .onControllerAttached(() => {
            try {
              this.controller.setDownloadDelegate(this.downloadDelegate);
            } catch (err) {
              hilog.warn(DOMAIN, TAG, 'set download delegate failed: %{public}s', JSON.stringify(err));
            }
          })
          .onPageBegin((event: OnPageBeginEvent) => {
            this.webLoading = true;
            this.loadError = '';
          })
          .onPageEnd((event: OnPageEndEvent) => {
            this.webLoading = false;
          })
          .onErrorReceive((event: OnErrorReceiveEvent) => {
            if (event.request.isMainFrame()) {
              this.webLoading = false;
              this.loadError = `${event.error.getErrorInfo()}（${event.error.getErrorCode()}）`;
            }
          })
          .onLoadIntercept((event: OnLoadInterceptEvent) => {
            if (!event.data.isMainFrame()) {
              return false;
            }
            return this.handleNavigation(event.data.getRequestUrl());
          })
          .onWindowNew((event: OnWindowNewEvent) => {
            this.handleWindowOpen(event.targetUrl);
            // 不创建新窗口，但必须告知 ArkWeb，否则渲染进程会一直被阻塞。
            event.handler.setWebController(null!);
          })
          .onShowFileSelector((event: OnShowFileSelectorEvent) => {
            this.pickFiles(event.fileSelector, event.result);
            return true;
          })
          .onHttpAuthRequest((event: OnHttpAuthRequestEvent) => {
            this.pendingAuth = event.handler;
            this.authHost = event.host;
            this.authRealm = event.realm;
            this.authUser = '';
            this.authPass = '';
            this.showAuth = true;
            return true;
          })

        if (this.webLoading && this.loadError.length === 0) {
          Column() {
            Row() {
              LoadingProgress()
                .width(22)
                .height(22)
                .color(PRIMARY)
            }
            .padding(10)
            .backgroundColor('#ffffff')
            .borderRadius(22)
            .shadow({ radius: 8, color: '#22000000', offsetX: 0, offsetY: 2 })
          }
          .width('100%')
          .height('100%')
          .justifyContent(FlexAlign.Start)
          .alignItems(HorizontalAlign.Center)
          .padding({ top: 16 })
          .hitTestBehavior(HitTestMode.None)
        }

        if (this.loadError.length > 0) {
          Column() {
            Column() {
              Text('无法加载工作台')
                .fontSize(18)
                .fontWeight(FontWeight.Bold)
                .fontColor(TEXT_MAIN)
              Text(this.loadError)
                .fontSize(13)
                .fontColor(TEXT_SUB)
                .margin({ top: 8 })
                .textAlign(TextAlign.Center)
              Text(this.serverUrl)
                .fontSize(12)
                .fontColor('#9ca3af')
                .margin({ top: 6 })
                .textAlign(TextAlign.Center)
              Row() {
                Button('重试')
                  .height(42)
                  .backgroundColor(PRIMARY)
                  .fontColor('#ffffff')
                  .onClick(() => {
                    this.reloadPage();
                  })
                Button('更换服务器')
                  .height(42)
                  .margin({ left: 12 })
                  .backgroundColor('#ffffff')
                  .fontColor('#374151')
                  .border({ width: 1, color: '#d1d5db' })
                  .onClick(() => {
                    this.openSetup();
                  })
              }
              .margin({ top: 20 })
            }
            .width('86%')
            .constraintSize({ maxWidth: 440 })
            .padding(24)
            .backgroundColor('#ffffff')
            .borderRadius(16)
            .shadow({ radius: 18, color: '#1a000000', offsetX: 0, offsetY: 6 })
          }
          .width('100%')
          .height('100%')
          .justifyContent(FlexAlign.Center)
          .alignItems(HorizontalAlign.Center)
          .backgroundColor('#e6f5f6fa')
        }
      }
      .width('100%')
      .layoutWeight(1)
    }
    .width('100%')
    .height('100%')
  }

  @Builder
  setupBuilder() {
    Scroll() {
      Column() {
        Column() {
          Image($r('app.media.app_icon'))
            .width(72)
            .height(72)
            .borderRadius(16)
            .margin({ top: 8 })
          Text('ICPC 备赛工作台')
            .fontSize(24)
            .fontWeight(FontWeight.Bold)
            .fontColor(TEXT_MAIN)
            .margin({ top: 16 })
          Text('HarmonyOS 客户端')
            .fontSize(13)
            .fontColor(TEXT_SUB)
            .margin({ top: 6 })
          Text('鸿蒙版通过系统 Web 组件连接你已部署的 ICPC 工作台服务。填写服务地址即可开始使用，练习数据保存在你的服务端。')
            .fontSize(14)
            .fontColor('#4b5563')
            .lineHeight(22)
            .margin({ top: 20 })
            .textAlign(TextAlign.Start)
          Text('服务地址')
            .fontSize(13)
            .fontColor('#374151')
            .fontWeight(FontWeight.Medium)
            .width('100%')
            .margin({ top: 24, bottom: 8 })
            .textAlign(TextAlign.Start)
          TextInput({ text: this.draftUrl, placeholder: 'http://192.168.1.100:3001' })
            .height(48)
            .fontSize(15)
            .backgroundColor('#f3f4f6')
            .borderRadius(10)
            .onChange((value: string) => {
              this.draftUrl = value;
            })
          Text('支持 http:// 与 https://，可填写局域网地址、NAS 或反向代理域名。')
            .fontSize(12)
            .fontColor('#9ca3af')
            .width('100%')
            .margin({ top: 8 })
            .textAlign(TextAlign.Start)
          if (this.testMessage.length > 0) {
            Text(this.testMessage)
              .fontSize(13)
              .fontColor(this.testOk ? '#15803d' : '#b45309')
              .width('100%')
              .margin({ top: 12 })
              .textAlign(TextAlign.Start)
          }
          Button(this.testing ? '正在测试…' : '测试连接')
            .width('100%')
            .height(46)
            .margin({ top: 20 })
            .backgroundColor('#ffffff')
            .fontColor(PRIMARY)
            .border({ width: 1, color: PRIMARY })
            .borderRadius(10)
            .enabled(!this.testing && !this.saving)
            .onClick(() => {
              this.testConnection();
            })
          Button(this.saving ? '正在保存…' : '保存并连接')
            .width('100%')
            .height(46)
            .margin({ top: 12 })
            .backgroundColor(PRIMARY)
            .fontColor('#ffffff')
            .borderRadius(10)
            .enabled(!this.testing && !this.saving)
            .onClick(() => {
              this.saveAndConnect();
            })
          if (this.serverUrl.length > 0) {
            Button('返回当前工作台')
              .width('100%')
              .height(44)
              .margin({ top: 12 })
              .backgroundColor(Color.Transparent)
              .fontColor(TEXT_SUB)
              .onClick(() => {
                this.enterWeb();
              })
          }
          Text('提示：请先在电脑或服务器上运行 ICPC 工作台服务（Docker 部署或 npm start），并确保鸿蒙设备能访问该地址。')
            .fontSize(12)
            .fontColor('#9ca3af')
            .lineHeight(18)
            .width('100%')
            .margin({ top: 20 })
            .textAlign(TextAlign.Start)
        }
        .width('100%')
        .constraintSize({ maxWidth: 520 })
        .padding(24)
        .backgroundColor('#ffffff')
        .borderRadius(20)
        .shadow({ radius: 24, color: '#14000000', offsetX: 0, offsetY: 8 })
      }
      .width('100%')
      .constraintSize({ minHeight: '100%' })
      .justifyContent(FlexAlign.Center)
      .alignItems(HorizontalAlign.Center)
      .padding({ left: 20, right: 20, top: 24, bottom: 24 })
    }
    .width('100%')
    .height('100%')
    .backgroundColor(PAGE_BG)
    .scrollBar(BarState.Off)
  }

  @Builder
  authBuilder() {
    Column() {
      Column() {
        Text('需要登录认证')
          .fontSize(18)
          .fontWeight(FontWeight.Bold)
          .fontColor(TEXT_MAIN)
        Text(this.authRealm.length > 0 ? `${this.authHost} · ${this.authRealm}` : this.authHost)
          .fontSize(12)
          .fontColor(TEXT_SUB)
          .margin({ top: 6 })
        TextInput({ text: this.authUser, placeholder: '用户名' })
          .height(46)
          .margin({ top: 16 })
          .backgroundColor('#f3f4f6')
          .borderRadius(10)
          .onChange((value: string) => {
            this.authUser = value;
          })
        TextInput({ text: this.authPass, placeholder: '密码' })
          .height(46)
          .margin({ top: 10 })
          .backgroundColor('#f3f4f6')
          .borderRadius(10)
          .type(InputType.Password)
          .onChange((value: string) => {
            this.authPass = value;
          })
        Row() {
          Button('取消')
            .layoutWeight(1)
            .height(44)
            .backgroundColor('#ffffff')
            .fontColor('#374151')
            .border({ width: 1, color: '#d1d5db' })
            .borderRadius(10)
            .onClick(() => {
              this.cancelAuth();
            })
          Button('登录')
            .layoutWeight(1)
            .height(44)
            .margin({ left: 12 })
            .backgroundColor(PRIMARY)
            .fontColor('#ffffff')
            .borderRadius(10)
            .onClick(() => {
              this.confirmAuth();
            })
        }
        .width('100%')
        .margin({ top: 18 })
      }
      .width('86%')
      .constraintSize({ maxWidth: 420 })
      .padding(22)
      .backgroundColor('#ffffff')
      .borderRadius(16)
      .shadow({ radius: 20, color: '#33000000', offsetX: 0, offsetY: 8 })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
    .alignItems(HorizontalAlign.Center)
    .backgroundColor('#99000000')
  }

  build() {
    Stack() {
      if (this.initialized && !this.showSetup && this.serverUrl.length > 0) {
        this.webViewBuilder()
      } else if (this.initialized) {
        this.setupBuilder()
      } else {
        Column() {
          LoadingProgress()
            .width(40)
            .height(40)
            .color(PRIMARY)
        }
        .width('100%')
        .height('100%')
        .justifyContent(FlexAlign.Center)
      }
      if (this.showAuth) {
        this.authBuilder()
      }
    }
    .width('100%')
    .height('100%')
    .backgroundColor(PAGE_BG)
  }
}
