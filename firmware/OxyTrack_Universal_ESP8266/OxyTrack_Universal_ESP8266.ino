/*
  OxyTrack Universal ESP8266 Firmware
  Board: Flying Fish UNO R3 + ESP8266 combo, ESP8266 side
  Arduino IDE board: Generic ESP8266 Module

  Website sensor selection:
  MQ-135 / MQ-5 / MQ-7 / MQ-8 -> A0 raw ADC
  DHT11 -> GPIO2 (D4), temperature + humidity
  MH-Z19B -> GPIO14 (D5) RX, GPIO12 (D6) TX

  Libraries: DHT sensor library by Adafruit; Adafruit Unified Sensor.
  Verify the combo-board A0 voltage limit before connecting any sensor AO.
  MQ ADC values are not calibrated PPM. Not a certified safety alarm.
*/
#include <ESP8266WiFi.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecure.h>
#include <SoftwareSerial.h>
#include <DHT.h>

#define DHT_PIN 2
#define DHT_TYPE DHT11
#define MHZ_RX_PIN 14
#define MHZ_TX_PIN 12

const char* SERVER_URL = "https://oxytrack-peach.vercel.app/api/sensors";
const char* WIFI_SSID = "YOUR_WIFI_NAME";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
const unsigned long CONFIG_INTERVAL_MS = 3000;
const unsigned long READING_INTERVAL_MS = 5000;

WiFiClientSecure tls;
SoftwareSerial mhzSerial(MHZ_RX_PIN, MHZ_TX_PIN);
DHT dht(DHT_PIN, DHT_TYPE);
String sensorName = "MQ-135";
String locationName = "Lab Room 2";
String deviceName = "OxyTrack";
bool deviceEnabled = false;
unsigned long lastConfigMs = 0;
unsigned long lastReadingMs = 0;

String lineAt(const String& body, int wanted) {
  int start = 0;
  for (int i = 0; i < wanted; i++) {
    int p = body.indexOf('\n', start);
    if (p < 0) return "";
    start = p + 1;
  }
  int end = body.indexOf('\n', start);
  if (end < 0) end = body.length();
  String out = body.substring(start, end);
  out.trim();
  return out;
}

String jsonSafe(const String& input) {
  String out;
  for (unsigned int i = 0; i < input.length(); i++) {
    char ch = input[i];
    if (ch == '"' || ch == '\\') out += '\\';
    if (ch >= 32) out += ch;
  }
  return out;
}

bool connectWiFi() {
  if (WiFi.status() == WL_CONNECTED) return true;
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(true);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
  Serial.print(F("Connecting Wi-Fi"));
  unsigned long started = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - started < 20000) {
    delay(300);
    Serial.print('.');
    yield();
  }
  if (WiFi.status() != WL_CONNECTED) {
    Serial.println(F("\nWi-Fi connection FAILED"));
    return false;
  }
  Serial.println(F("\nWi-Fi connected"));
  Serial.print(F("IP: "));
  Serial.println(WiFi.localIP());
  return true;
}

bool fetchDeviceConfig() {
  if (!connectWiFi()) {
    deviceEnabled = false;
    return false;
  }
  HTTPClient http;
  tls.setInsecure();
  String url = String(SERVER_URL) + "?action=device-config&format=text";
  if (!http.begin(tls, url)) {
    Serial.println(F("Config request could not start"));
    deviceEnabled = false;
    return false;
  }
  int code = http.GET();
  if (code == HTTP_CODE_OK) {
    String body = http.getString();
    String enabled = lineAt(body, 0);
    String nextSensor = lineAt(body, 1);
    String nextLocation = lineAt(body, 2);
    String nextName = lineAt(body, 3);
    if (enabled != "0" && enabled != "1") {
      Serial.println(F("Invalid config; stopping readings"));
      deviceEnabled = false;
    } else {
      deviceEnabled = (enabled == "1");
      if (nextSensor.length()) sensorName = nextSensor;
      if (nextLocation.length()) locationName = nextLocation;
      if (nextName.length()) deviceName = nextName;
    }
    Serial.print(F("Device: "));
    Serial.println(deviceEnabled ? F("STARTED") : F("STOPPED"));
    Serial.print(F("Selected sensor: "));
    Serial.println(sensorName);
    Serial.print(F("Location: "));
    Serial.println(locationName);
  } else {
    Serial.print(F("Config HTTP error: "));
    Serial.println(code);
    if (code > 0) Serial.println(http.getString());
    deviceEnabled = false;
  }
  http.end();
  return code == HTTP_CODE_OK;
}

bool isMQ(const String& s) {
  return s == "MQ-135" || s == "MQ-5" || s == "MQ-7" || s == "MQ-8";
}

int readMQAverage() {
  const int count = 20;
  long total = 0;
  for (int i = 0; i < count; i++) {
    total += analogRead(A0);
    delay(5);
    yield();
  }
  return (int)(total / count);
}

bool readMHZ19B(int &ppm) {
  const byte command[9] = {0xFF, 0x01, 0x86, 0, 0, 0, 0, 0, 0x79};
  while (mhzSerial.available()) mhzSerial.read();
  mhzSerial.write(command, 9);
  byte response[9];
  int received = 0;
  unsigned long started = millis();
  while (millis() - started < 1000 && received < 9) {
    if (mhzSerial.available()) response[received++] = (byte)mhzSerial.read();
    else delay(2);
    yield();
  }
  if (received != 9 || response[0] != 0xFF || response[1] != 0x86) {
    Serial.println(F("MH-Z19B response timeout/invalid header"));
    return false;
  }
  byte checksum = 0;
  for (int i = 1; i < 8; i++) checksum += response[i];
  checksum = (byte)(0xFF - checksum + 1);
  if (checksum != response[8]) {
    Serial.println(F("MH-Z19B checksum error"));
    return false;
  }
  ppm = (int)response[2] * 256 + response[3];
  return ppm > 0 && ppm <= 10000;
}

bool postReading(const String& payload) {
  if (!connectWiFi()) return false;
  HTTPClient http;
  tls.setInsecure();
  if (!http.begin(tls, SERVER_URL)) {
    Serial.println(F("POST request could not start"));
    return false;
  }
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(payload);
  Serial.print(F("Server HTTP: "));
  Serial.println(code);
  String response = http.getString();
  if (response.length()) Serial.println(response);
  http.end();
  return code == 201;
}

void sendSelectedSensorReading() {
  if (!deviceEnabled) return;
  String common = "\"location\":\"" + jsonSafe(locationName) +
                  "\",\"sensor\":\"" + jsonSafe(sensorName) +
                  "\",\"deviceName\":\"" + jsonSafe(deviceName) + "\",";

  if (isMQ(sensorName)) {
    int adc = readMQAverage();
    Serial.print(sensorName);
    Serial.print(F(" raw ADC: "));
    Serial.println(adc);
    postReading("{" + common + "\"value\":" + String(adc) + "}");
    return;
  }

  if (sensorName == "DHT11") {
    // DHT11 needs a slow sampling interval. Read humidity and temperature
    // in one transaction; retry once after the library's 2-second cache window.
    float humidity = dht.readHumidity();
    float temperature = dht.readTemperature();

    if (isnan(temperature) || isnan(humidity)) {
      Serial.println(F("DHT11 first read failed; retrying after 2.1 seconds"));
      delay(2100);
      yield();
      humidity = dht.readHumidity();
      temperature = dht.readTemperature();
    }

    if (isnan(temperature) || isnan(humidity)) {
      Serial.print(F("DHT11 FAILED | temperature NaN: "));
      Serial.print(isnan(temperature) ? F("YES") : F("NO"));
      Serial.print(F(" | humidity NaN: "));
      Serial.println(isnan(humidity) ? F("YES") : F("NO"));
      Serial.println(F("No DHT11 data sent"));
      return;
    }

    Serial.print(F("DHT11 temperature: "));
    Serial.print(temperature, 1);
    Serial.print(F(" C | humidity: "));
    Serial.print(humidity, 1);
    Serial.println(F(" %"));
    String payload = "{" + common + "\"value\":" + String(temperature, 1) +
                     ",\"humidity\":" + String(humidity, 1) + "}";
    postReading(payload);
    return;
  }

  if (sensorName == "MH-Z19B") {
    int ppm = 0;
    if (!readMHZ19B(ppm)) return;
    Serial.print(F("MH-Z19B CO2: "));
    Serial.print(ppm);
    Serial.println(F(" ppm"));
    postReading("{" + common + "\"value\":" + String(ppm) + "}");
    return;
  }
  Serial.println(F("Selected sensor not supported"));
}

void setup() {
  Serial.begin(115200);
  delay(500);
  Serial.println();
  Serial.println(F("OxyTrack Universal ESP8266 starting"));
  pinMode(A0, INPUT);
  dht.begin();
  mhzSerial.begin(9600);
  connectWiFi();
  fetchDeviceConfig();
  lastConfigMs = millis();
  lastReadingMs = millis();
}

void loop() {
  unsigned long now = millis();
  if (now - lastConfigMs >= CONFIG_INTERVAL_MS) {
    lastConfigMs = now;
    fetchDeviceConfig();
  }
  if (deviceEnabled && now - lastReadingMs >= READING_INTERVAL_MS) {
    lastReadingMs = now;
    sendSelectedSensorReading();
  }
  delay(10);
}