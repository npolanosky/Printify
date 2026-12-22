"""Network bridge for Brother P-touch USB label printers.

Claims the printer on the ESP32's USB host port and exposes its raw byte stream
on a TCP port (9100 by default). Rasterizing stays in Printify; this component
only moves bytes and decodes the printer's 32-byte status frames for sensors.
"""

import esphome.codegen as cg
from esphome.components import binary_sensor, sensor, socket, text_sensor
from esphome.components.usb_host import (
    CONF_PID,
    CONF_VID,
    USBClient,
    register_usb_client,
)
import esphome.config_validation as cv
from esphome.const import (
    CONF_ID,
    CONF_MODEL,
    CONF_PORT,
    CONF_STATUS,
    DEVICE_CLASS_CONNECTIVITY,
    DEVICE_CLASS_PROBLEM,
    DEVICE_CLASS_RUNNING,
    ENTITY_CATEGORY_DIAGNOSTIC,
    UNIT_MILLIMETER,
)

DEPENDENCIES = ["usb_host", "network"]
AUTO_LOAD = ["binary_sensor", "sensor", "socket", "text_sensor"]

CONF_CONNECTED = "connected"
CONF_PRINTING = "printing"
CONF_PROBLEM = "problem"
CONF_TAPE_WIDTH = "tape_width"
CONF_CLIENT_TIMEOUT = "client_timeout"
CONF_POLL_INTERVAL = "poll_interval"

BROTHER_VID = 0x04F9

brother_ptouch_ns = cg.esphome_ns.namespace("brother_ptouch")
BrotherPtouch = brother_ptouch_ns.class_("BrotherPtouch", USBClient)


def _consume_sockets(config):
    # One active client plus one waiting in the backlog.
    socket.consume_sockets(2, "brother_ptouch")(config)
    socket.consume_sockets(1, "brother_ptouch", socket.SocketType.TCP_LISTEN)(config)
    return config


CONFIG_SCHEMA = cv.All(
    cv.COMPONENT_SCHEMA.extend(
        {
            cv.GenerateID(): cv.declare_id(BrotherPtouch),
            cv.Optional(CONF_VID, default=BROTHER_VID): cv.hex_uint16_t,
            # 0 matches any Brother product, so a printer left in Editor Lite
            # mode (different PID) can still be recognised and reported.
            cv.Optional(CONF_PID, default=0): cv.hex_uint16_t,
            cv.Optional(CONF_PORT, default=9100): cv.port,
            cv.Optional(
                CONF_POLL_INTERVAL, default="10s"
            ): cv.positive_time_period_milliseconds,
            cv.Optional(
                CONF_CLIENT_TIMEOUT, default="60s"
            ): cv.positive_time_period_milliseconds,
            cv.Optional(CONF_CONNECTED): binary_sensor.binary_sensor_schema(
                device_class=DEVICE_CLASS_CONNECTIVITY,
            ),
            cv.Optional(CONF_PRINTING): binary_sensor.binary_sensor_schema(
                device_class=DEVICE_CLASS_RUNNING,
            ),
            cv.Optional(CONF_PROBLEM): binary_sensor.binary_sensor_schema(
                device_class=DEVICE_CLASS_PROBLEM,
            ),
            cv.Optional(CONF_TAPE_WIDTH): sensor.sensor_schema(
                unit_of_measurement=UNIT_MILLIMETER,
                accuracy_decimals=0,
                icon="mdi:tape-measure",
            ),
            cv.Optional(CONF_STATUS): text_sensor.text_sensor_schema(
                icon="mdi:printer",
            ),
            cv.Optional(CONF_MODEL): text_sensor.text_sensor_schema(
                entity_category=ENTITY_CATEGORY_DIAGNOSTIC,
            ),
        }
    ),
    _consume_sockets,
)


async def to_code(config):
    var = await register_usb_client(config)
    cg.add(var.set_port(config[CONF_PORT]))
    cg.add(var.set_poll_interval(config[CONF_POLL_INTERVAL]))
    cg.add(var.set_client_timeout(config[CONF_CLIENT_TIMEOUT]))

    for key in (CONF_CONNECTED, CONF_PRINTING, CONF_PROBLEM):
        if key in config:
            sens = await binary_sensor.new_binary_sensor(config[key])
            cg.add(getattr(var, f"set_{key}_binary_sensor")(sens))
    if CONF_TAPE_WIDTH in config:
        cg.add(var.set_tape_width_sensor(await sensor.new_sensor(config[CONF_TAPE_WIDTH])))
    for key in (CONF_STATUS, CONF_MODEL):
        if key in config:
            sens = await text_sensor.new_text_sensor(config[key])
            cg.add(getattr(var, f"set_{key}_text_sensor")(sens))
