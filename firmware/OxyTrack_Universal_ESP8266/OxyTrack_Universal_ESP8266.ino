#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecure.h>
#include <WiFiManager.h>
#include <SoftwareSerial.h>
#include <DHT.h>

// Libraries needed in Arduino IDE:
// 1) WiFiManager by tzapu
// 2) DHT sensor library by Adafruit (+ Adafruit Unified Sensor)
#define DHTPIN D5
#define DHTTYPE DHT11
#define MHZ_RX D6
#define MHZ_TX D7

const char* SERVER_URL = "https://oxytrack-peach.vercel.app/api/sensors";
const char* SETUP_AP_NAME = "OxyTrack-Setup";
const char* SETUP_AP_PASSWORD = "oxytrack123"; // Connect to this AP to enter/change Wi-Fi.

WiFiClientSecure secureClient;
DHT dht(DHTPIN, DHTTYPE);
SoftwareSerial mhzSerial(MHZ_RX, MHZ_TX);

String selectedSensor = "MQ-135";
String locationName = "Lab Room 2";
String deviceName = "OxyTrack";
bool deviceEnabled = false;

unsigned long lastConfigCheck = 0;
unsigned long lastReading = 0;
const unsigned long CONFIG_INTERVAL = 3000;
const unsigned long READING_INTERVAL = 5000;

void connectWiFi() {
  WiFi.mode(WIFI_STA);
  WiFiManager wifiManager;
  wifiManager.setConfigPortalTimeout(0); // Keep setup portal open until Wi-Fi is configured.
  Serial.println("\nIf Wi-Fi is not saved/available, connect phone to OxyTrack-Setup");
  Serial.println("Setup AP password: oxytrack123");
  if (!wifiManager.autoConnect(SETUP_AP_NAME, SETUP_AP_PASSWORD)) {
    Serial.println("Wi-Fi setup failed; restarting...");
    delay(1000);
    ESP.restart();
  }
  Serial.println("\nWi-Fi connected!");
  Serial.print("IP: ");
  Serial.println(WiFi.localIP());
}

String lineAt(const String& text, int wanted) {
  int start = 0;
  for (int i = 0; i < wanted; i++) {
    int p = text.indexOf('\n', start);
    if (p < 0) return "";
    start = p + 1;
  }
  int end = text.indexOf('\n', start);
  if (end < 0) end = text.length();
  String out = text.substring(start, end);
  out.trim();
  return out;
}

void checkDeviceConfig() {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  secureClient.setInsecure(); // Demo TLS; production should validate server certificate.
  String url = String(SERVER_URL) + "?action=device-config&format=text";
  if (!http.begin(secureClient, url)) return;
  int code = http.GET();
  if (code == HTTP_CODE_OK) {
    String body = http.getString();
    deviceEnabled = lineAt(body, 0) == "1";
    String nextSensor = lineAt(body, 1);
    if (nextSensor.length()) selectedSensor = nextSensor;
    String nextLocation = lineAt(body, 2);
    if (nextLocation.length()) locationName = nextLocation;
    String nextName = lineAt(body, 3);
    if (nextName.length()) deviceName = nextName;
    Serial.println("\n--- OxyTrack device config ---");
    Serial.println("State: " + String(deviceEnabled ? "STARTED" : "STOPPED"));
    Serial.println("Sensor: " + selectedSensor);
    Serial.println("Location: " + locationName);
  } else {
    Serial.printf("Config HTTP: %d\n", code);
  }
  http.end();
}

bool readMHZ19(int &ppm) {
  while (mhzSerial.available()) mhzSerial.read();
  byte cmd[9] = {0xFF, 0x01, 0x86, 0, 0, 0, 0, 0, 0x79};
  mhzSerial.write(cmd, 9);
  mhzSerial.flush();
  byte response[9];
  unsigned long started = millis();
  int count = 0;
  while (millis() - started < 1000 && count < 9) {
    if (mhzSerial.available()) response[count++] = mhzSerial.read();
    yield();
  }
  if (count != 9 || response[0] != 0xFF || response[1] != 0x86) return false;
  byte sum = 0;
  for (int i = 1; i < 8; i++) sum += response[i];
  byte checksum = 0xFF - sum + 1;
  if (checksum != response[8]) return false;
  ppm = ((int)response[2] << 8) | response[3];
  return true;
}

bool readSensor(float &value, float &humidity, bool &hasHumidity) {
  humidity = 0;
  hasHumidity = false;
  if (selectedSensor == "MQ-135" || selectedSensor == "MQ-5" ||
      selectedSensor == "MQ-7" || selectedSensor == "MQ-8") {
    value = analogRead(A0); // Raw ADC only; NOT calibrated gas concentration.
    return true;
  }
  if (selectedSensor == "DHT11") {
    float t = dht.readTemperature();
    float h = dht.readHumidity();
    if (isnan(t) || isnan(h)) return false;
    value = t;
    humidity = h;
    hasHumidity = true;
    return true;
  }
  if (selectedSensor == "MH-Z19B") {
    int co2 = 0;
    if (!readMHZ19(co2)) return false;
    value = co2;
    return true;
  }
  Serial.println("Unknown sensor selection.");
  return false;
}

void sendReading(float value, float humidity, bool hasHumidity) {
  if (WiFi.status() != WL_CONNECTED) return;
  HTTPClient http;
  secureClient.setInsecure();
  if (!http.begin(secureClient, SERVER_URL)) return;
  http.addHeader("Content-Type", "application/json");
  String json = "{";
  json += "\"location\":\"" + locationName + "\",";
  json += "\"sensor\":\"" + selectedSensor + "\",";
  json += "\"deviceName\":\"" + deviceName + "\",";
  json += "\"value\":" + String(value, 2);
  if (hasHumidity) json += ",\"humidity\":" + String(humidity, 1);
  json += "}";
  int code = http.POST(json);
  Serial.println("Sensor: " + selectedSensor);
  Serial.println("Value: " + String(value, 2));
  if (hasHumidity) Serial.println("Humidity: " + String(humidity, 1) + "%");
  Serial.printf("Server HTTP: %d\n", code);
  if (code > 0) Serial.println(http.getString());
  http.end();
}

void setup() {
  Serial.begin(115200);
  delay(500);
  dht.begin();
  mhzSerial.begin(9600);
  connectWiFi();
  checkDeviceConfig();
}

void loop() {
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("Wi-Fi lost. Reconnecting / opening OxyTrack setup portal...");
    connectWiFi();
  }
  unsigned long now = millis();
  if (now - lastConfigCheck >= CONFIG_INTERVAL) {
    lastConfigCheck = now;
    checkDeviceConfig();
  }
  if (deviceEnabled && now - lastReading >= READING_INTERVAL) {
    lastReading = now;
    float value = 0, humidity = 0;
    bool hasHumidity = false;
    if (readSensor(value, humidity, hasHumidity)) sendReading(value, humidity, hasHumidity);
    else Serial.println("Sensor read failed. Check selected sensor and wiring.");
  }
  delay(20);
}