/*
  OxyTrack ESP8266 - MQ gas-sensor raw ADC firmware
  Board: Flying Fish UNO R3 + ESP8266 combo (ESP8266 side)
  Select Generic ESP8266 Module in Arduino IDE.
  Replace Wi-Fi placeholders with the same credentials already used by your board.
  A0 input voltage limit depends on the combo-board divider. Verify the board limit
  before connecting a sensor output; do not assume A0 accepts 3.3V.
*/
#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecure.h>

const char* SERVER_URL = "https://oxytrack-peach.vercel.app/api/sensors";
const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

WiFiClientSecure tls;
String sensorName = "MQ-8";
String locationName = "Lab Room 2";
String deviceName = "OxyTrack";
bool deviceEnabled = false;
unsigned long lastConfigMs = 0;
unsigned long lastReadMs = 0;
const unsigned long CONFIG_MS = 2000;
const unsigned long READ_MS = 5000;

String getLine(const String& body, int index) {
  int start = 0;
  for (int i = 0; i < index; i++) {
    int p = body.indexOf('\n', start);
    if (p < 0) return "";
    start = p + 1;
  }
  int end = body.indexOf('\n', start);
  if (end < 0) end = body.length();
  String s = body.substring(start, end);
  s.trim();
  return s;
}

bool connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print("Connecting Wi-Fi");
  unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 20000) {
    delay(300);
    Serial.print(".");
    yield();
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println("\nWi-Fi connection FAILED");
    return false;
  }
  Serial.println("\nWi-Fi connected");
  Serial.print("IP: ");
  Serial.println(WiFi.localIP());
  return true;
}

void fetchDeviceConfig() {
  if (!connectWiFi()) return;
  HTTPClient http;
  tls.setInsecure(); // HTTPS encryption without certificate verification.
  String url = String(SERVER_URL) + "?action=device-config&format=text";
  if (!http.begin(tls, url)) {
    Serial.println("Config request could not start");
    return;
  }
  int code = http.GET();
  if (code == HTTP_CODE_OK) {
    String body = http.getString();
    String enabledLine = getLine(body, 0);
    String nextSensor = getLine(body, 1);
    String nextLocation = getLine(body, 2);
    String nextName = getLine(body, 3);
    deviceEnabled = (enabledLine == "1");
    if (nextSensor.length()) sensorName = nextSensor;
    if (nextLocation.length()) locationName = nextLocation;
    if (nextName.length()) deviceName = nextName;
    Serial.print("Device state: ");
    Serial.println(deviceEnabled ? "STARTED" : "STOPPED");
    Serial.print("Sensor: "); Serial.println(sensorName);
    Serial.print("Location: "); Serial.println(locationName);
  } else {
    Serial.print("Config HTTP error: ");
    Serial.println(code);
    if (code > 0) Serial.println(http.getString());
    // Fail closed: never keep sending if the server cannot confirm START.
    deviceEnabled = false;
  }
  http.end();
}

bool isMqAnalogSensor(const String& sensor) {
  return sensor == "MQ-135" || sensor == "MQ-5" ||
         sensor == "MQ-7" || sensor == "MQ-8";
}

int readMqAverage() {
  const int SAMPLE_COUNT = 16; // same averaging count as the reference firmware
  long total = 0;
  for (int i = 0; i < SAMPLE_COUNT; i++) {
    total += analogRead(A0);
    delay(4);
    yield();
  }
  return (int)(total / SAMPLE_COUNT);
}

void sendMQReading() {
  if (!deviceEnabled || !isMqAnalogSensor(sensorName)) return;
  if (!connectWiFi()) return;

  int raw = readMqAverage();
  HTTPClient http;
  tls.setInsecure();
  if (!http.begin(tls, SERVER_URL)) {
    Serial.println("Reading request could not start");
    return;
  }
  http.addHeader("Content-Type", "application/json");
  String payload = "{";
  payload += "\"location\":\"" + locationName + "\",";
  payload += "\\\"sensor\\\":\\\"" + sensorName + "\\\"",";
  payload += "\"deviceName\":\"" + deviceName + "\",";
  payload += "\"value\":" + String(raw);
  payload += "}";
  int code = http.POST(payload);
  Serial.print("Sensor: " + sensorName + " | Average ADC: ");
  Serial.println(raw);
  Serial.print("Server HTTP: ");
  Serial.println(code);
  if (code > 0) Serial.println(http.getString());
  http.end();
}

void setup() {
  Serial.begin(115200);
  delay(400);
  Serial.println("\nOxyTrack MQ-8 firmware starting");
  pinMode(A0, INPUT);
  connectWiFi();
  fetchDeviceConfig();
}

void loop() {
  unsigned long now = millis();
  if (now - lastConfigMs >= CONFIG_MS) {
    lastConfigMs = now;
    fetchDeviceConfig();
  }
  if (deviceEnabled && isMqAnalogSensor(sensorName) && now - lastReadMs >= READ_MS) {
    lastReadMs = now;
    sendMQReading();
  }
  delay(10);
}
