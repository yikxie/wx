// index.js
const API_BASE = 'http://47.121.189.97:8000/api';
const app = getApp();

let global_token = ""; // 存放华为云直连的 Token

// 【核心修复 1】：将 str2ab 函数直接写在文件头部，彻底抛弃不靠谱的 util.js
function str2ab(str) {
  let array = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    array[i] = str.charCodeAt(i);
  }
  return array.buffer;
}

Page({
  data: {
    deviceData: {}, fmt: {}, outdoor: { city: '惠州', temp: '--', humi: '--', wind: '--' },
    isOnline: false, 
    isAutoMode: true, // 默认开启
    isFanOn: false,
    envStatusText: '✅ 运行正常', envStatusClass: 'env-normal',
    sysLogs: [], timer: null,
    
    // NFC 配置相关
    nfc_show: false,
    wifi: { name: "", passwd: "" }
  },

  onLoad() {
    this.API_request_Token();
    this.NFCAdapter = wx.getNFCAdapter();

    this.fetchData();
    this.fetchOutdoor();
    this.data.timer = setInterval(() => { this.fetchData(); this.fetchOutdoor(); }, 4000);
  },
  
  onUnload() { clearInterval(this.data.timer); },

  addLog(msg) {
    const t = new Date().toTimeString().split(' ')[0];
    this.setData({ sysLogs: [`[${t}] ${msg}`, ...this.data.sysLogs].slice(0, 8) });
  },

  // 获取外部天气
  fetchOutdoor() {
    wx.request({
      url: `${API_BASE}/weather/outdoor?t=${new Date().getTime()}`,
      success: (res) => { 
        if (res.data.code === 200) {
          this.setData({ outdoor: { city: res.data.data.city, temp: res.data.data.out_temp, humi: res.data.data.out_humi, wind: res.data.data.wind_speed } }); 
        } 
      }
    });
  },

  // 获取传感器最新数据
  fetchData() {
    wx.request({
      url: `${API_BASE}/device/latest/${app.globalData.device_id}?t=${new Date().getTime()}`,
      success: (res) => {
        if (res.data.code === 200 && res.data.data) {
          const d = res.data.data;
          this.setData({
            deviceData: d,
            fmt: { temp: d.temperature||0, humi: d.humidity||0, co2: d.co2||0, tvoc: d.tvoc||0, als: d.als||0, ps: d.ps||0 },
            isAutoMode: d.auto_mode === 1,
            isFanOn: d.fan_status === 1
          });
        }
      }
    });
  },

  // ================= 华为云直连控制逻辑 =================
  API_request_Token() {
    wx.request({
      url: `https://${app.globalData.iamEndpoint}/v3/auth/tokens?nocatalog=true`,
      method: "POST",
      data: {
        auth: {
          identity: {
            methods: ["password"],
            password: { user: { domain: { name: app.globalData.userName }, name: app.globalData.iamUserName, password: app.globalData.iamUserPassword } }
          },
          scope: { project: { name: app.globalData.productName } }
        }
      },
      success: (res) => {
        global_token = res.header["X-Subject-Token"];
        this.addLog("✅ 华为云直连Token获取成功");
      }
    });
  },

  API_send_device_cmd(cmd, data) {
    this.addLog(`指令下发中: ${cmd}=${data.value}`);
    if (!global_token) { this.addLog("❌ Token为空，请重启小程序"); return; }
    wx.request({
      url: `https://${app.globalData.iotDAEndpoint}/v5/iot/${app.globalData.project_id}/devices/${app.globalData.device_id}/commands`,
      header: { "X-Auth-Token": global_token },
      method: "POST",
      data: { service_id: 'control', command_name: cmd, paras: data },
      success: (res) => {
        if(res.statusCode === 200 || res.statusCode === 201) {
           this.addLog(`✅ 设备已响应控制`);
        } else {
           this.addLog(`❌ 控制失败: ${res.statusCode}`);
        }
      }
    });
  },

  onAutoModeChange(e) {
    const isChecked = e.detail.value;
    this.setData({ isAutoMode: isChecked });
    this.API_send_device_cmd("autoMode", { value: isChecked ? 'ON' : 'OFF' });
  },

  onFanSwitchChange(e) {
    const isChecked = e.detail.value;
    this.setData({ isFanOn: isChecked });
    this.API_send_device_cmd("fan", { value: isChecked ? 'ON' : 'OFF' });
  },

  // ================= NFC 碰一碰配网逻辑 (脱离 util 版) =================
  toggleNfcPanel() {
    this.setData({ nfc_show: !this.data.nfc_show });
  },
  
  bind_wifi_ssid_Input(e) { 
    this.setData({ 'wifi.name': e.detail.value }); 
  },

  bind_wifi_passwd_Input(e) { 
    this.setData({ 'wifi.passwd': e.detail.value }); 
  },

  bind_wifi_start_set_button() {
    if (!this.data.wifi.name || !this.data.wifi.passwd) {
      wx.showToast({ title: "账号密码不能为空", icon: "none" });
      return;
    }
    
    this.addLog("开启 NFC 碰一碰配网...");
    wx.showLoading({ title: "请将手机贴近开发板", mask: true });

    try {
      // 组装带有安全结束符 \0 的 payload，防止单片机死机
      const payload = `{"ssid":"${this.data.wifi.name}","passwd":"${this.data.wifi.passwd}"}\0`;
      
      // 使用自带的 str2ab，绝对不会再报错！
      const records = [{
        id: str2ab(new Date().getTime().toString()),
        type: str2ab('t'), 
        payload: str2ab(payload),
        tnf: 2,
      }];

      // 开启 NFC 寻卡模式
      this.NFCAdapter.startDiscovery({
        success: () => {
          this.NFCAdapter.onDiscovered((res) => {
            wx.hideLoading(); // 收到标签响应，先关掉转圈
            this.addLog("📡 检测到标签，正在写入...");
            
            const ndef = this.NFCAdapter.getNdef();
            ndef.connect({
              success: () => {
                this.writeNdefMessage(ndef, records);
              },
              fail: () => {
                this.addLog("❌ NFC 连接失败");
                wx.showToast({ title: "请勿移开手机", icon: "error" });
              }
            });
          });
        },
        fail: (err) => {
          wx.hideLoading();
          this.addLog("❌ 寻卡失败，手机不支持或未开启 NFC");
          wx.showToast({ title: "NFC 异常", icon: "error" });
        }
      });
    } catch (error) {
      // 万一遇到任何 JS 异常，强行关闭 Loading，绝不卡死
      wx.hideLoading();
      this.addLog("❌ 程序内部异常: " + error.message);
    }
  },

  writeNdefMessage(ndef, records) {
    ndef.writeNdefMessage({
      records: records,
      success: () => {
        wx.vibrateShort({ type: 'heavy' }); 
        wx.showToast({ title: "配网下发成功", icon: "success" });
        this.addLog("✅ 新的 WiFi 信息已写入 NFC 标签！");
        setTimeout(() => { this.setData({ nfc_show: false }); }, 1500);
      },
      fail: () => { 
        wx.showToast({ title: "写入失败", icon: "error" }); 
        this.addLog("❌ NFC 写入失败，请重试");
      },
      complete: () => {
        ndef.close();
        this.NFCAdapter.offDiscovered();
        this.NFCAdapter.stopDiscovery();
      }
    });
  }
});