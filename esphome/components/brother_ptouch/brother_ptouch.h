#pragma once

#include "esphome/components/binary_sensor/binary_sensor.h"
#include "esphome/components/sensor/sensor.h"
#include "esphome/components/socket/socket.h"
#include "esphome/components/text_sensor/text_sensor.h"
#include "esphome/components/usb_host/usb_host.h"
#include "esphome/core/component.h"
#include "esphome/core/helpers.h"

#include <array>
#include <atomic>
#include <memory>
#include <string>
#include <vector>

namespace esphome::brother_ptouch {

// Raw TCP <-> USB bulk bridge for a Brother P-touch printer.
//
// Threading: USB completion callbacks run in the usb_host task. They only touch
// the atomics and, while an IN transfer is outstanding, in_buffer_/in_length_.
// Everything else belongs to the main loop.
class BrotherPtouch : public usb_host::USBClient {
 public:
  BrotherPtouch(uint16_t vid, uint16_t pid) : usb_host::USBClient(vid, pid) {}

  void setup() override;
  void loop() override;
  void dump_config() override;

  void set_port(uint16_t port) { this->port_ = port; }
  void set_poll_interval(uint32_t ms) { this->poll_interval_ = ms; }
  void set_client_timeout(uint32_t ms) { this->client_timeout_ = ms; }

  // Condition summary for a status light, most urgent first.
  enum Condition : uint8_t { NO_PRINTER, NOT_RESPONDING, OVERHEATING, PROBLEM, PRINTING, READY };
  Condition get_condition() const;

  SUB_BINARY_SENSOR(connected)
  SUB_BINARY_SENSOR(printing)
  SUB_BINARY_SENSOR(problem)
  SUB_SENSOR(tape_width)
  SUB_TEXT_SENSOR(status)
  SUB_TEXT_SENSOR(model)

 protected:
  static constexpr size_t TX_BUFFER_SIZE = 8192;
  static constexpr size_t STATUS_SIZE = 32;
  static constexpr int MAX_OUT_IN_FLIGHT = 4;

  enum InState : uint8_t { IN_IDLE, IN_PENDING, IN_DONE };

  void on_connected() override;
  void on_disconnected() override;

  bool find_printer_interface_();
  void start_server_();
  void accept_client_();
  void read_client_();
  void write_client_();
  void close_client_(const char *reason);

  void pump_out_();
  void pump_in_();
  void cancel_transfers_();
  void recover_();
  void poll_status_();

  size_t tx_free_() const { return TX_BUFFER_SIZE - this->tx_count_; }
  bool tx_idle_() const { return this->tx_count_ == 0 && this->out_in_flight_.load() == 0; }
  void queue_tx_(const uint8_t *data, size_t length);

  void handle_printer_data_(const uint8_t *data, size_t length);
  void handle_status_frame_();
  void set_status_(const std::string &status);
  void publish_offline_();

  uint16_t port_{9100};
  uint32_t poll_interval_{10000};
  uint32_t client_timeout_{60000};

  std::unique_ptr<socket::ListenSocket> server_;
  std::unique_ptr<socket::Socket> client_;
  std::vector<uint8_t> to_client_;
  uint32_t last_client_activity_{0};
  uint32_t next_server_attempt_{0};
  HighFrequencyLoopRequester high_freq_;

  bool ready_{false};
  bool interface_claimed_{false};
  uint8_t interface_number_{0};
  uint8_t alternate_setting_{0};
  uint8_t in_ep_{0};
  uint8_t out_ep_{0};
  uint16_t in_mps_{0};
  uint16_t out_mps_{0};

  std::array<uint8_t, TX_BUFFER_SIZE> tx_buffer_{};
  size_t tx_head_{0};
  size_t tx_count_{0};
  uint32_t last_tx_progress_{0};
  std::atomic<int> out_in_flight_{0};
  std::atomic<uint32_t> out_completed_{0};
  uint32_t out_completed_seen_{0};
  std::atomic<bool> usb_error_{false};

  std::atomic<uint8_t> in_state_{IN_IDLE};
  std::array<uint8_t, usb_host::USB_MAX_PACKET_SIZE> in_buffer_{};
  size_t in_length_{0};
  uint32_t next_in_{0};

  std::array<uint8_t, STATUS_SIZE> frame_{};
  size_t frame_length_{0};
  bool printing_{false};
  bool problem_{false};
  bool overheating_{false};
  uint32_t printing_since_{0};
  bool needs_reset_{true};
  bool awaiting_poll_{false};
  uint8_t missed_polls_{0};
  uint32_t poll_sent_{0};
  uint32_t next_poll_{0};
  std::string last_status_;
};

}  // namespace esphome::brother_ptouch
