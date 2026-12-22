#include "brother_ptouch.h"

#include "esphome/components/network/util.h"
#include "esphome/core/hal.h"
#include "esphome/core/log.h"

#include <algorithm>
#include <cerrno>
#include <cinttypes>
#include <cstring>

namespace esphome::brother_ptouch {

static const char *const TAG = "brother_ptouch";

static constexpr uint8_t USB_CLASS_PRINTER_ID = 0x07;
static constexpr uint32_t IN_RETRY_MS = 20;
static constexpr uint32_t POLL_REPLY_TIMEOUT_MS = 3000;
static constexpr uint32_t PRINTING_TIMEOUT_MS = 60000;
static constexpr uint32_t TX_STALL_TIMEOUT_MS = 60000;

static bool reached(uint32_t now, uint32_t deadline) { return static_cast<int32_t>(now - deadline) >= 0; }

// ┌─────────────────────┐
// │  Component lifecycle │
// └─────────────────────┘

void BrotherPtouch::setup() {
  usb_host::USBClient::setup();
  this->publish_offline_();
}

BrotherPtouch::Condition BrotherPtouch::get_condition() const {
  if (!this->ready_)
    return this->problem_ ? PROBLEM : NO_PRINTER;
  if (this->missed_polls_ >= 3)
    return NOT_RESPONDING;
  if (this->overheating_)
    return OVERHEATING;
  if (this->problem_)
    return PROBLEM;
  return this->printing_ ? PRINTING : READY;
}

void BrotherPtouch::dump_config() {
  ESP_LOGCONFIG(TAG,
                "Brother P-touch bridge:\n"
                "  TCP port: %u\n"
                "  Status poll: %" PRIu32 " ms\n"
                "  Printer ready: %s",
                this->port_, this->poll_interval_, YESNO(this->ready_));
}

void BrotherPtouch::loop() {
  // USBClient::loop() disables itself when idle; this loop must keep running
  // to service sockets and status polls.
  this->process_usb_events_();

  if (this->usb_error_.exchange(false) && this->ready_)
    this->recover_();

  if (this->server_ == nullptr) {
    this->start_server_();
  } else {
    this->accept_client_();
  }

  if (this->client_ != nullptr)
    this->read_client_();

  if (this->ready_) {
    this->pump_out_();
    this->pump_in_();
    this->poll_status_();
  }

  if (this->client_ != nullptr)
    this->write_client_();

  if (this->client_ != nullptr && this->tx_idle_() && !this->printing_ &&
      millis() - this->last_client_activity_ > this->client_timeout_)
    this->close_client_("idle timeout");
}

// ┌──────────────────┐
// │  USB connection  │
// └──────────────────┘

bool BrotherPtouch::find_printer_interface_() {
  const usb_config_desc_t *config;
  if (usb_host_get_active_config_descriptor(this->device_handle_, &config) != ESP_OK)
    return false;

  // Walk every descriptor so alternate settings are considered too.
  const auto *raw = reinterpret_cast<const uint8_t *>(config);
  const usb_intf_desc_t *intf = nullptr;
  uint8_t in_ep = 0, out_ep = 0;
  uint16_t in_mps = 0, out_mps = 0;

  for (size_t offset = 0; offset + 2 <= config->wTotalLength;) {
    const uint8_t length = raw[offset];
    const uint8_t type = raw[offset + 1];
    if (length < 2 || offset + length > config->wTotalLength)
      break;

    if (type == USB_B_DESCRIPTOR_TYPE_INTERFACE && length >= USB_INTF_DESC_SIZE) {
      const auto *candidate = reinterpret_cast<const usb_intf_desc_t *>(raw + offset);
      ESP_LOGD(TAG, "Interface %u alt %u: class %02X/%02X/%02X, %u endpoints", candidate->bInterfaceNumber,
               candidate->bAlternateSetting, candidate->bInterfaceClass, candidate->bInterfaceSubClass,
               candidate->bInterfaceProtocol, candidate->bNumEndpoints);
      intf = candidate->bInterfaceClass == USB_CLASS_PRINTER_ID ? candidate : nullptr;
      in_ep = out_ep = 0;
    } else if (type == USB_B_DESCRIPTOR_TYPE_ENDPOINT && length >= USB_EP_DESC_SIZE && intf != nullptr) {
      const auto *ep = reinterpret_cast<const usb_ep_desc_t *>(raw + offset);
      if ((ep->bmAttributes & USB_BM_ATTRIBUTES_XFERTYPE_MASK) == USB_BM_ATTRIBUTES_XFER_BULK) {
        if (USB_EP_DESC_GET_EP_DIR(ep)) {
          in_ep = ep->bEndpointAddress;
          in_mps = USB_EP_DESC_GET_MPS(ep);
        } else {
          out_ep = ep->bEndpointAddress;
          out_mps = USB_EP_DESC_GET_MPS(ep);
        }
      }
      if (in_ep != 0 && out_ep != 0) {
        this->interface_number_ = intf->bInterfaceNumber;
        this->alternate_setting_ = intf->bAlternateSetting;
        this->in_ep_ = in_ep;
        this->out_ep_ = out_ep;
        this->in_mps_ = in_mps;
        this->out_mps_ = out_mps;
        return in_mps > 0 && out_mps > 0 && in_mps <= usb_host::USB_MAX_PACKET_SIZE &&
               out_mps <= usb_host::USB_MAX_PACKET_SIZE;
      }
    }
    offset += length;
  }
  return false;
}

void BrotherPtouch::on_connected() {
  usb_host::UsbDeviceInfo info;
  if (this->get_device_info(info)) {
    ESP_LOGI(TAG, "USB device %04X:%04X %s %s (serial %s)", info.vendor_id, info.product_id, info.manufacturer,
             info.product, info.serial_number);
    if (this->model_text_sensor_ != nullptr)
      this->model_text_sensor_->publish_state(info.product);
  }

  if (!this->find_printer_interface_()) {
    // P-touch models with Editor Lite enabled enumerate as mass storage.
    ESP_LOGE(TAG, "No usable USB printer interface. Turn Editor Lite off on the printer.");
    this->set_status_("Not in printer mode (turn Editor Lite off)");
    this->problem_ = true;
    if (this->problem_binary_sensor_ != nullptr)
      this->problem_binary_sensor_->publish_state(true);
    return;
  }

  esp_err_t err = usb_host_interface_claim(this->handle_, this->device_handle_, this->interface_number_,
                                           this->alternate_setting_);
  if (err != ESP_OK) {
    ESP_LOGE(TAG, "Interface claim failed: %s", esp_err_to_name(err));
    this->set_status_("USB claim failed");
    return;
  }

  this->interface_claimed_ = true;
  this->problem_ = this->overheating_ = false;
  this->tx_head_ = this->tx_count_ = 0;
  this->frame_length_ = 0;
  this->printing_ = false;
  this->needs_reset_ = true;
  this->awaiting_poll_ = false;
  this->missed_polls_ = 0;
  this->usb_error_.store(false);
  this->in_state_.store(IN_IDLE);
  this->next_in_ = this->next_poll_ = this->last_tx_progress_ = millis();
  this->ready_ = true;

  ESP_LOGI(TAG, "Printer interface %u ready (OUT %02X/%u, IN %02X/%u)", this->interface_number_, this->out_ep_,
           this->out_mps_, this->in_ep_, this->in_mps_);
  if (this->connected_binary_sensor_ != nullptr)
    this->connected_binary_sensor_->publish_state(true);
  this->set_status_("Connected");
}

void BrotherPtouch::on_disconnected() {
  if (this->interface_claimed_) {
    ESP_LOGW(TAG, "Printer disconnected");
    this->ready_ = false;
    this->cancel_transfers_();
    esp_err_t err = usb_host_interface_release(this->handle_, this->device_handle_, this->interface_number_);
    if (err != ESP_OK)
      ESP_LOGE(TAG, "Interface release failed: %s", esp_err_to_name(err));
    this->interface_claimed_ = false;
  }
  this->ready_ = false;
  this->tx_head_ = this->tx_count_ = 0;
  this->close_client_("printer disconnected");
  this->publish_offline_();
  usb_host::USBClient::on_disconnected();
}

// Cancelled transfers still complete through the USB task. Wait for them, since
// the interface cannot be released while any are outstanding.
void BrotherPtouch::cancel_transfers_() {
  for (uint8_t ep : {this->out_ep_, this->in_ep_}) {
    usb_host_endpoint_halt(this->device_handle_, ep);
    usb_host_endpoint_flush(this->device_handle_, ep);
  }
  const uint32_t start = millis();
  while ((this->out_in_flight_.load() > 0 || this->in_state_.load() == IN_PENDING) && millis() - start < 100)
    delay(1);
}

void BrotherPtouch::recover_() {
  ESP_LOGW(TAG, "USB transfer error, resetting endpoints");
  this->close_client_("USB transfer error");
  this->cancel_transfers_();
  for (uint8_t ep : {this->out_ep_, this->in_ep_}) {
    usb_host_endpoint_clear(this->device_handle_, ep);
    // CLEAR_FEATURE(ENDPOINT_HALT) resets the device side of the pipe.
    this->control_transfer(usb_host::USB_TYPE_STANDARD | usb_host::USB_RECIP_ENDPOINT, 0x01, 0, ep,
                           [](const usb_host::TransferStatus &) {});
  }
  this->tx_head_ = this->tx_count_ = 0;
  this->frame_length_ = 0;
  this->printing_ = false;
  this->needs_reset_ = true;
  this->awaiting_poll_ = false;
  this->usb_error_.store(false);
  this->in_state_.store(IN_IDLE);
  this->next_in_ = this->next_poll_ = millis() + 500;
  this->last_tx_progress_ = millis();
}

// ┌───────────────────┐
// │  USB data pumping  │
// └───────────────────┘

void BrotherPtouch::queue_tx_(const uint8_t *data, size_t length) {
  if (this->tx_idle_())
    this->last_tx_progress_ = millis();
  for (size_t i = 0; i < length && this->tx_count_ < TX_BUFFER_SIZE; i++) {
    this->tx_buffer_[(this->tx_head_ + this->tx_count_) % TX_BUFFER_SIZE] = data[i];
    this->tx_count_++;
  }
}

void BrotherPtouch::pump_out_() {
  const uint32_t completed = this->out_completed_.load();
  if (completed != this->out_completed_seen_) {
    this->out_completed_seen_ = completed;
    this->last_tx_progress_ = millis();
  }

  while (this->tx_count_ > 0 && this->out_in_flight_.load() < MAX_OUT_IN_FLIGHT) {
    // Only contiguous bytes go into one packet; a short packet is harmless.
    const size_t length =
        std::min({this->tx_count_, static_cast<size_t>(this->out_mps_), TX_BUFFER_SIZE - this->tx_head_});
    this->out_in_flight_.fetch_add(1);
    const bool ok = this->transfer_out(
        this->out_ep_,
        [this](const usb_host::TransferStatus &status) {
          if (!status.success && status.error_code != USB_TRANSFER_STATUS_CANCELED &&
              status.error_code != USB_TRANSFER_STATUS_NO_DEVICE)
            this->usb_error_.store(true);
          this->out_completed_.fetch_add(1);
          this->out_in_flight_.fetch_sub(1);
        },
        &this->tx_buffer_[this->tx_head_], length);
    if (!ok) {
      this->out_in_flight_.fetch_sub(1);
      break;
    }
    this->tx_head_ = (this->tx_head_ + length) % TX_BUFFER_SIZE;
    this->tx_count_ -= length;
  }

  // The printer NAKs while its buffer is full, which is normal. Only a very
  // long stall means the job can never drain.
  if (!this->tx_idle_() && millis() - this->last_tx_progress_ > TX_STALL_TIMEOUT_MS)
    this->recover_();
}

void BrotherPtouch::pump_in_() {
  if (this->in_state_.load(std::memory_order_acquire) == IN_DONE) {
    const size_t length = this->in_length_;
    if (length > 0)
      this->handle_printer_data_(this->in_buffer_.data(), length);
    // P-touch printers answer idle reads with empty packets; pace the retries.
    this->next_in_ = millis() + (length > 0 ? 0 : IN_RETRY_MS);
    this->in_state_.store(IN_IDLE);
  }

  if (this->in_state_.load() == IN_IDLE && reached(millis(), this->next_in_)) {
    this->in_state_.store(IN_PENDING);
    const bool ok = this->transfer_in(
        this->in_ep_,
        [this](const usb_host::TransferStatus &status) {
          this->in_length_ = 0;
          if (status.success) {
            this->in_length_ = std::min(status.data_len, this->in_buffer_.size());
            memcpy(this->in_buffer_.data(), status.data, this->in_length_);
          } else if (status.error_code != USB_TRANSFER_STATUS_CANCELED &&
                     status.error_code != USB_TRANSFER_STATUS_NO_DEVICE) {
            this->usb_error_.store(true);
          }
          this->in_state_.store(IN_DONE, std::memory_order_release);
        },
        this->in_mps_);
    if (!ok) {
      this->in_state_.store(IN_IDLE);
      this->next_in_ = millis() + 500;
    }
  }
}

// ┌──────────────┐
// │  TCP server  │
// └──────────────┘

void BrotherPtouch::start_server_() {
  if (!network::is_connected() || !reached(millis(), this->next_server_attempt_))
    return;
  this->next_server_attempt_ = millis() + 5000;

  auto server = socket::socket_ip_loop_monitored(SOCK_STREAM, 0);
  if (server == nullptr) {
    ESP_LOGW(TAG, "Socket creation failed: errno %d", errno);
    return;
  }
  int enable = 1;
  server->setsockopt(SOL_SOCKET, SO_REUSEADDR, &enable, sizeof(enable));
  struct sockaddr_storage address;
  const socklen_t length =
      socket::set_sockaddr_any(reinterpret_cast<struct sockaddr *>(&address), sizeof(address), this->port_);
  if (server->setblocking(false) != 0 || length == 0 ||
      server->bind(reinterpret_cast<struct sockaddr *>(&address), length) != 0 || server->listen(1) != 0) {
    ESP_LOGW(TAG, "Listen on port %u failed: errno %d", this->port_, errno);
    return;
  }
  this->server_ = std::move(server);
  ESP_LOGI(TAG, "Listening on TCP port %u", this->port_);
}

void BrotherPtouch::accept_client_() {
  // One client at a time; others wait in the backlog. A new client also waits
  // for the previous job to drain and print, because its ESC @ would abort it.
  if (this->client_ != nullptr || (this->ready_ && (!this->tx_idle_() || this->printing_)) || !this->server_->ready())
    return;

  struct sockaddr_storage address;
  socklen_t length = sizeof(address);
  auto client = this->server_->accept_loop_monitored(reinterpret_cast<struct sockaddr *>(&address), &length);
  if (client == nullptr)
    return;
  if (!this->ready_) {
    // Closing at once lets the sender report "printer not connected".
    ESP_LOGW(TAG, "Rejecting client: printer not connected");
    client->close();
    return;
  }

  client->setblocking(false);
  int enable = 1;
  client->setsockopt(IPPROTO_TCP, TCP_NODELAY, &enable, sizeof(enable));
  this->client_ = std::move(client);
  this->to_client_.clear();
  this->awaiting_poll_ = false;
  this->last_client_activity_ = millis();
  this->high_freq_.start();
  ESP_LOGD(TAG, "Client connected");
}

void BrotherPtouch::read_client_() {
  while (this->tx_free_() > 0) {
    uint8_t buffer[512];
    const ssize_t received = this->client_->read(buffer, std::min(sizeof(buffer), this->tx_free_()));
    if (received > 0) {
      this->queue_tx_(buffer, received);
      this->last_client_activity_ = millis();
      continue;
    }
    if (received == 0) {
      this->close_client_("closed by peer");
    } else if (errno != EAGAIN && errno != EWOULDBLOCK) {
      this->close_client_("read error");
    }
    return;
  }
}

void BrotherPtouch::write_client_() {
  if (this->to_client_.empty())
    return;
  const ssize_t written = this->client_->write(this->to_client_.data(), this->to_client_.size());
  if (written > 0) {
    this->to_client_.erase(this->to_client_.begin(), this->to_client_.begin() + written);
    this->last_client_activity_ = millis();
  } else if (written < 0 && errno != EAGAIN && errno != EWOULDBLOCK) {
    this->close_client_("write error");
  }
}

void BrotherPtouch::close_client_(const char *reason) {
  if (this->client_ == nullptr)
    return;
  ESP_LOGD(TAG, "Client disconnected: %s", reason);
  this->client_->close();
  this->client_.reset();
  this->to_client_.clear();
  this->high_freq_.stop();
  // The job may have been cut off mid-raster, so resynchronise before the next
  // poll. The delay keeps ESC @ away from a label that is still printing.
  this->needs_reset_ = true;
  this->next_poll_ = millis() + this->poll_interval_;
}

// ┌───────────────────┐
// │  Printer status   │
// └───────────────────┘

void BrotherPtouch::poll_status_() {
  const uint32_t now = millis();

  if (this->printing_ && now - this->printing_since_ > PRINTING_TIMEOUT_MS)
    this->printing_ = false;

  if (this->awaiting_poll_ && now - this->poll_sent_ > POLL_REPLY_TIMEOUT_MS) {
    this->awaiting_poll_ = false;
    this->needs_reset_ = true;
    if (this->missed_polls_ < 255)
      this->missed_polls_++;
    ESP_LOGW(TAG, "No status reply from printer (%u missed)", this->missed_polls_);
    if (this->missed_polls_ >= 3)
      this->set_status_("Not responding");
  }

  if (this->client_ != nullptr || this->awaiting_poll_ || this->printing_ || !this->tx_idle_() ||
      !reached(now, this->next_poll_))
    return;

  if (this->needs_reset_) {
    // Invalidate (100 nulls) then ESC @, the same preamble Printify sends.
    const uint8_t nulls[100] = {};
    const uint8_t initialize[] = {0x1B, 0x40};
    this->queue_tx_(nulls, sizeof(nulls));
    this->queue_tx_(initialize, sizeof(initialize));
    this->frame_length_ = 0;
    this->needs_reset_ = false;
  }
  const uint8_t request[] = {0x1B, 0x69, 0x53};
  this->queue_tx_(request, sizeof(request));
  this->awaiting_poll_ = true;
  this->poll_sent_ = now;
  this->next_poll_ = now + this->poll_interval_;
}

void BrotherPtouch::handle_printer_data_(const uint8_t *data, size_t length) {
  if (this->client_ != nullptr) {
    // Status frames are tiny; a client that never reads must not grow this.
    if (this->to_client_.size() + length <= 2048) {
      this->to_client_.insert(this->to_client_.end(), data, data + length);
    } else {
      this->close_client_("not reading replies");
    }
  }

  for (size_t i = 0; i < length; i++) {
    // Frames start 0x80 0x20; drop bytes until aligned.
    if (this->frame_length_ == 0 && data[i] != 0x80)
      continue;
    if (this->frame_length_ == 1 && data[i] != 0x20) {
      this->frame_length_ = data[i] == 0x80 ? 1 : 0;
      continue;
    }
    this->frame_[this->frame_length_++] = data[i];
    if (this->frame_length_ == STATUS_SIZE) {
      this->frame_length_ = 0;
      this->handle_status_frame_();
    }
  }
}

void BrotherPtouch::handle_status_frame_() {
  struct Flag {
    uint8_t mask;
    const char *text;
  };
  // Bit meanings from Brother's P-touch raster command reference.
  static const Flag ERRORS_1[] = {
      {0x01, "No tape"}, {0x04, "Cutter jam"}, {0x08, "Weak batteries"}, {0x40, "Wrong power adapter"}};
  static const Flag ERRORS_2[] = {{0x01, "Wrong tape"}, {0x10, "Cover open"}, {0x20, "Overheating"}};

  const uint8_t error1 = this->frame_[8], error2 = this->frame_[9];
  const uint8_t width = this->frame_[10], status_type = this->frame_[18], phase = this->frame_[19];
  ESP_LOGD(TAG, "Status: type %02X phase %02X errors %02X/%02X tape %u mm type %02X", status_type, phase, error1,
           error2, width, this->frame_[11]);

  this->awaiting_poll_ = false;
  this->missed_polls_ = 0;

  const bool problem = error1 != 0 || error2 != 0 || status_type == 0x02;
  this->problem_ = problem;
  this->overheating_ = error1 == 0 && error2 == 0x20;
  // 0x01 = print complete, 0x06 = phase change (phase 1 = printing).
  if (problem || status_type == 0x01) {
    this->printing_ = false;
  } else if (status_type == 0x06) {
    this->printing_ = phase == 0x01;
    this->printing_since_ = millis();
  }

  std::string text;
  if (problem) {
    for (const auto &flag : ERRORS_1) {
      if (error1 & flag.mask)
        text += (text.empty() ? "" : ", ") + std::string(flag.text);
    }
    for (const auto &flag : ERRORS_2) {
      if (error2 & flag.mask)
        text += (text.empty() ? "" : ", ") + std::string(flag.text);
    }
    if (text.empty())
      text = "Printer error";
  } else {
    text = this->printing_ ? "Printing" : "Ready";
  }
  this->set_status_(text);

  if (this->problem_binary_sensor_ != nullptr)
    this->problem_binary_sensor_->publish_state(problem);
  if (this->printing_binary_sensor_ != nullptr)
    this->printing_binary_sensor_->publish_state(this->printing_);
  if (this->tape_width_sensor_ != nullptr && this->tape_width_sensor_->get_raw_state() != width)
    this->tape_width_sensor_->publish_state(width);
}

void BrotherPtouch::set_status_(const std::string &status) {
  if (status == this->last_status_)
    return;
  this->last_status_ = status;
  ESP_LOGI(TAG, "Printer status: %s", status.c_str());
  if (this->status_text_sensor_ != nullptr)
    this->status_text_sensor_->publish_state(status);
}

void BrotherPtouch::publish_offline_() {
  this->printing_ = this->problem_ = this->overheating_ = false;
  if (this->connected_binary_sensor_ != nullptr)
    this->connected_binary_sensor_->publish_state(false);
  if (this->printing_binary_sensor_ != nullptr)
    this->printing_binary_sensor_->publish_state(false);
  if (this->problem_binary_sensor_ != nullptr)
    this->problem_binary_sensor_->publish_state(false);
  if (this->tape_width_sensor_ != nullptr)
    this->tape_width_sensor_->publish_state(NAN);
  this->set_status_("Disconnected");
}

}  // namespace esphome::brother_ptouch
