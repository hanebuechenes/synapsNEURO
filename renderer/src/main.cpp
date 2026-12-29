#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <atomic>
#include <fcntl.h>
#include <sys/mman.h>
#include <unistd.h>

#include <dlfcn.h>
#include <filesystem>
#include <fstream>
#include <iostream>
#include <mutex>
#include <random>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>
#include <netinet/in.h>
#include <arpa/inet.h>
#include <sys/socket.h>
#include <unistd.h>

extern "C" {
#include "synaps_dsp.h"
#include "synaps_adda.h"
}

namespace fs = std::filesystem;

struct ParamState {
    synaps_dsp_param_info_t info{};
    float current = 0.0f;
    float target = 0.0f;
    float ghost = 0.0f;
    bool locked = false;
};

struct FxInsert {
    std::string bundle;
    void* so_handle = nullptr;
    const synaps_dsp_api_t* api = nullptr;
    synaps_dsp_instance_t* inst = nullptr;
};

struct SlotInstance {
    std::string slot_id;
    std::string bundle_name;
    void* so_handle = nullptr;
    const synaps_dsp_api_t* api = nullptr;
    synaps_dsp_instance_t* inst = nullptr;
    bool enabled = true;
    bool mute = false;
    bool solo = false;
    float gain = 0.8f;
    float smooth_gain = 0.0f;
    float ghost_gain = 0.8f;
    float pan = 0.0f;
    float crossfade_gain = 1.0f;
    float send_sat = 0.0f;
    float send_space = 0.0f;
    synaps_adda_state_t dc_state{};
    std::vector<ParamState> params;
    std::vector<std::string> fx_chain;
    std::vector<FxInsert> fx_chain_inserts;
    float rms = 0.0f;
    float peak = 0.0f;
    uint32_t clip_count = 0;
};

struct TensorSnapshot {
    uint64_t seq = 0;
    std::string mode = "autonomous";
    float master_rms = 0.0f;
    float master_peak = 0.0f;
    float master_dc = 0.0f;
    uint32_t master_clips = 0;
    std::vector<SlotInstance*> slot_refs;
};


namespace {
struct NeuroShmRing {
    std::atomic<uint64_t> write_idx;
    uint32_t sample_rate;
    uint32_t channels;
    uint32_t capacity_frames;
    float data[48000 * 2];
};

inline NeuroShmRing* neuro_shm_ring() {
    static NeuroShmRing* ring = []() -> NeuroShmRing* {
        int fd = shm_open("/synaps_neuro_pcm", O_CREAT | O_RDWR, 0666);
        if (fd < 0) return nullptr;
        if (ftruncate(fd, sizeof(NeuroShmRing)) != 0) {
            close(fd);
            return nullptr;
        }
        void* p = mmap(nullptr, sizeof(NeuroShmRing), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
        close(fd);
        if (p == MAP_FAILED) return nullptr;
        auto* r = static_cast<NeuroShmRing*>(p);
        if (r->capacity_frames != 48000) {
            r->sample_rate = 48000;
            r->channels = 2;
            r->capacity_frames = 48000;
            r->write_idx.store(0, std::memory_order_relaxed);
        }
        return r;
    }();
    return ring;
}


static float read_cached_master_gain() {
    static std::atomic<float> cached{1.0f};
    static std::atomic<long long> last_check_ms{0};
    using namespace std::chrono;
    long long now_ms = duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
    long long prev = last_check_ms.load(std::memory_order_relaxed);
    if (now_ms - prev < 250) {
        return cached.load(std::memory_order_relaxed);
    }
    last_check_ms.store(now_ms, std::memory_order_relaxed);
    std::ifstream f("/opt/synapsNEURO/.master_gain.json");
    if (!f.good()) return cached.load(std::memory_order_relaxed);
    std::string txt((std::istreambuf_iterator<char>(f)), std::istreambuf_iterator<char>());
    auto pos = txt.find("master_gain");
    if (pos != std::string::npos) {
        auto col = txt.find(':', pos);
        if (col != std::string::npos) {
            try {
                float v = std::stof(txt.substr(col + 1));
                if (v < 0.0f) v = 0.0f;
                if (v > 2.0f) v = 2.0f;
                cached.store(v, std::memory_order_relaxed);
                return v;
            } catch (...) {}
        }
    }
    return cached.load(std::memory_order_relaxed);
}

inline void neuro_shm_push_stereo(const float* l, const float* r, size_t n) {
    NeuroShmRing* ring = neuro_shm_ring();
    if (!ring || n == 0 || !l || !r) return;
    const uint32_t cap = ring->capacity_frames;
    if (cap == 0) return;
    static float prev_end_l = 0.0f;
    static float prev_end_r = 0.0f;
    static bool have_prev = false;
    uint64_t idx = ring->write_idx.load(std::memory_order_relaxed);
    const size_t xfade = (n < 8) ? n : 8;
    for (size_t i = 0; i < n; ++i) {
        float sl = l[i];
        float sr = r[i];
        if (!std::isfinite(sl) || std::fabs(sl) > 16.0f) sl = 0.0f;
        if (!std::isfinite(sr) || std::fabs(sr) > 16.0f) sr = 0.0f;
        if (have_prev && i < xfade) {
            const float t = static_cast<float>(i + 1) / static_cast<float>(xfade);
            sl = prev_end_l * (1.0f - t) + sl * t;
            sr = prev_end_r * (1.0f - t) + sr * t;
        }
        uint64_t pos = (idx + i) % cap;
        ring->data[pos * 2 + 0] = sl;
        ring->data[pos * 2 + 1] = sr;
        if (i + 1 == n) {
            prev_end_l = sl;
            prev_end_r = sr;
            have_prev = true;
        }
    }
    ring->write_idx.store(idx + n, std::memory_order_release);
}
} // namespace


namespace {
struct RendererCmd {
    std::string cmd;
    std::vector<std::string> fx_chain;
    std::string mode;
    std::string slot_id;
    std::string bundle;
    std::string param_id;
    bool has_mute = false;
    bool mute = false;
    bool has_solo = false;
    bool solo = false;
    bool has_gain = false;
    float gain = 0.8f;
    bool has_send_sat = false;
    float send_sat = 0.0f;
    bool has_send_space = false;
    float send_space = 0.0f;
    bool has_value = false;
    float value = 0.0f;
};

inline std::string json_get_str(const std::string& j, const std::string& key) {
    std::string pat = "\"" + key + "\"";
    size_t p = j.find(pat);
    if (p == std::string::npos) return "";
    p = j.find(':', p + pat.size());
    if (p == std::string::npos) return "";
    size_t q1 = j.find('"', p + 1);
    if (q1 == std::string::npos) return "";
    size_t q2 = j.find('"', q1 + 1);
    if (q2 == std::string::npos) return "";
    return j.substr(q1 + 1, q2 - q1 - 1);
}

inline bool json_get_num(const std::string& j, const std::string& key, float& out) {
    std::string pat = "\"" + key + "\"";
    size_t p = j.find(pat);
    if (p == std::string::npos) return false;
    p = j.find(':', p + pat.size());
    if (p == std::string::npos) return false;
    try {
        out = std::stof(j.substr(p + 1));
        return true;
    } catch (...) {
        return false;
    }
}

inline bool json_get_bool(const std::string& j, const std::string& key, bool& out) {
    std::string pat = "\"" + key + "\"";
    size_t p = j.find(pat);
    if (p == std::string::npos) return false;
    size_t c = j.find(':', p + pat.size());
    if (c == std::string::npos) return false;
    std::string tail = j.substr(c + 1, 12);
    if (tail.find("true") != std::string::npos) { out = true; return true; }
    if (tail.find("false") != std::string::npos) { out = false; return true; }
    return false;
}

inline RendererCmd parse_renderer_cmd(const std::string& msg) {
    RendererCmd c;
    c.cmd = json_get_str(msg, "cmd");
    c.mode = json_get_str(msg, "mode");
    c.slot_id = json_get_str(msg, "slot_id");
    c.bundle = json_get_str(msg, "bundle");
    c.param_id = json_get_str(msg, "param_id");
    c.has_mute = json_get_bool(msg, "mute", c.mute);
    c.has_solo = json_get_bool(msg, "solo", c.solo);
    c.has_gain = json_get_num(msg, "gain", c.gain);
    c.has_send_sat = json_get_num(msg, "send_sat", c.send_sat);
    c.has_send_space = json_get_num(msg, "send_space", c.send_space);
    c.has_value = json_get_num(msg, "value", c.value);
    if (c.cmd.empty() && !c.mode.empty()) c.cmd = "set_mode";
    if (msg.find("\"fx_chain\"") != std::string::npos) {
        size_t kpos = msg.find("\"fx_chain\"");
        size_t lb = msg.find('[', kpos);
        size_t rb = (lb != std::string::npos) ? msg.find(']', lb) : std::string::npos;
        if (lb != std::string::npos && rb != std::string::npos && rb > lb) {
            std::string arr = msg.substr(lb + 1, rb - lb - 1);
            size_t p0 = 0;
            while (p0 < arr.size()) {
                size_t q1 = arr.find('"', p0);
                if (q1 == std::string::npos) break;
                size_t q2 = arr.find('"', q1 + 1);
                if (q2 == std::string::npos) break;
                std::string item = arr.substr(q1 + 1, q2 - q1 - 1);
                if (!item.empty()) c.fx_chain.push_back(item);
                p0 = q2 + 1;
            }
        }
    }

    return c;
}
} // namespace

class RendererEngine {
public:
    explicit RendererEngine(double sr = 48000.0, uint32_t block = 256)
        : sr_(sr), block_(block), rng_(42) {
        synaps_adda_reset(&master_dc_, sr_);
        synaps_adda_reset(&master_dc_r_, sr_);
        master_dc_cfg_ = {1.0f, 20.0f, 0.0f, 1.0f};
    }

    ~RendererEngine() {
        for (auto& s : slots_) {
            destroy_slot(s);
        }
    }

    bool load_bundle_slot(const std::string& slot_id, const fs::path& bundle_dir) {
        fs::path manifest = bundle_dir / "manifest.json";
        if (!fs::exists(manifest)) return false;

        std::ifstream in(manifest);
        std::string content((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
        std::string entry = extract_json_string(content, "linux_x86_64");
        if (entry.empty()) entry = extract_json_string(content, "entry");
        fs::path so_path = entry.empty() ? fs::path{} : (bundle_dir / entry);
        if (so_path.empty() || !fs::exists(so_path)) {
            fs::path fallback = bundle_dir / "bin/linux_x86_64" / ("lib" + bundle_dir.stem().string() + ".so");
            if (fs::exists(fallback)) so_path = fallback;
        }
        if (so_path.empty() || !fs::exists(so_path)) return false;
        void* handle = dlopen(so_path.c_str(), RTLD_NOW);
        if (!handle) {
            std::cerr << "[renderer] dlopen failed: " << so_path << " (" << dlerror() << ")\n";
            return false;
        }

        auto get_api = reinterpret_cast<const synaps_dsp_api_t*(*)()>(dlsym(handle, "synaps_dsp_get_api"));
        if (!get_api) {
            dlclose(handle);
            return false;
        }

        const synaps_dsp_api_t* api = get_api();
        if (!api || api->abi_major != SYNAPS_DSP_ABI_VERSION_MAJOR) {
            dlclose(handle);
            return false;
        }

        synaps_dsp_instance_t* inst = nullptr;
        if (api->create && api->create(sr_, block_, &inst) != SYNAPS_DSP_OK || !inst) {
            dlclose(handle);
            return false;
        }

        SlotInstance slot;
        slot.slot_id = slot_id;
        slot.bundle_name = bundle_dir.filename().string();
        slot.so_handle = handle;
        slot.api = api;
        slot.inst = inst;
        synaps_adda_reset(&slot.dc_state, sr_);

        uint32_t pcount = api->get_param_count ? api->get_param_count(inst) : 0;
        for (uint32_t i = 0; i < pcount; ++i) {
            ParamState ps{};
            if (api->get_param_info && api->get_param_info(inst, i, &ps.info) == SYNAPS_DSP_OK) {
                ps.current = ps.info.default_val;
                ps.target = ps.info.default_val;
                ps.ghost = ps.info.default_val;
                slot.params.push_back(ps);
            }
        }

        std::lock_guard<std::mutex> lk(mtx_);
        bool replaced = false;
        for (auto& existing : slots_) {
            if (existing.slot_id == slot_id) {
                if (existing.inst && existing.api && existing.api->destroy) {
                    existing.api->destroy(existing.inst);
                }
                if (existing.so_handle) {
                    dlclose(existing.so_handle);
                }
                slot.mute = existing.mute;
                slot.solo = existing.solo;
                slot.gain = existing.gain;
                slot.send_sat = existing.send_sat;
                slot.send_space = existing.send_space;
                existing = std::move(slot);
                replaced = true;
                break;
            }
        }
        if (!replaced) {
            slots_.push_back(std::move(slot));
        }
        std::cout << "[renderer] loaded slot " << slot_id << " (" << bundle_dir.filename().string()
                  << ", params=" << pcount << ")\n";
        return true;
    }

    void enqueue_cmd(const RendererCmd& cmd) {
        std::lock_guard<std::mutex> lk(cmd_mtx_);
        cmd_queue_.push_back(cmd);
    }

    void drain_cmds(const fs::path& mod_root) {
        std::vector<RendererCmd> batch;
        {
            std::lock_guard<std::mutex> lk(cmd_mtx_);
            batch.swap(cmd_queue_);
        }
        for (const auto& c : batch) {
            if (c.cmd == "set_mode" && !c.mode.empty()) {
                set_mode(c.mode);
            } else if (c.cmd == "set_fx_chain" && !c.slot_id.empty()) {
                set_fx_chain(c.slot_id, mod_root, c.fx_chain);
            } else if (c.cmd == "set_mixer" && !c.slot_id.empty()) {
                set_mixer(
                    c.slot_id,
                    c.has_mute ? c.mute : false,
                    c.has_solo ? c.solo : false,
                    c.has_gain ? c.gain : 0.8f,
                    c.has_send_sat ? c.send_sat : 0.1f,
                    c.has_send_space ? c.send_space : 0.2f
                );
            } else if (c.cmd == "set_param" && !c.slot_id.empty() && !c.param_id.empty() && c.has_value) {
                set_param_target(c.slot_id, c.param_id, c.value, true);
            } else if (c.cmd == "load_bundle" && !c.slot_id.empty() && !c.bundle.empty()) {
                /* SYNAPS_LOAD_BUNDLE_DEBOUNCE_V1 */
                static std::unordered_map<std::string, std::pair<std::string, std::chrono::steady_clock::time_point>> last_loads;
                const auto now = std::chrono::steady_clock::now();
                const std::string key_bundle = c.bundle;
                auto it = last_loads.find(c.slot_id);
                if (it != last_loads.end() && it->second.first == key_bundle) {
                    const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(now - it->second.second).count();
                    if (ms < 1500) {
                        continue;
                    }
                }
                last_loads[c.slot_id] = {key_bundle, now};

                fs::path p = fs::path(c.bundle).is_absolute() ? fs::path(c.bundle) : (mod_root / c.bundle);
                std::cerr << "[renderer] cmd load_bundle slot=" << c.slot_id
                          << " mod_root=" << mod_root << " p=" << p
                          << " exists=" << fs::exists(p) << "\n" << std::flush;
                if (fs::exists(p)) {
                    bool ok = load_bundle_slot(c.slot_id, p);
                    std::cerr << "[renderer] load_bundle_slot ok=" << ok << "\n" << std::flush;
                }
            } else if (c.cmd == "panic_mute") {
                std::vector<std::string> ids;
                {
                    std::lock_guard<std::mutex> lk(mtx_);
                    for (const auto& s : slots_) ids.push_back(s.slot_id);
                }
                for (const auto& sid : ids) {
                    set_mixer(sid, true, false, 0.0f, 0.0f, 0.0f);
                }
                std::vector<float> zero_l(256, 0.0f), zero_r(256, 0.0f);
                neuro_shm_push_stereo(zero_l.data(), zero_r.data(), zero_l.size());
            }
        }
    }

    void set_mode(const std::string& mode) {
        std::lock_guard<std::mutex> lk(mtx_);
        mode_ = mode;
    }

    void set_param_target(const std::string& slot_id, const std::string& param_id, float value, bool from_brain) {
        std::lock_guard<std::mutex> lk(mtx_);
        for (auto& s : slots_) {
            if (s.slot_id != slot_id) continue;
            for (auto& p : s.params) {
                if (p.info.id == param_id) {
                    float clamped = std::max(p.info.min_val, std::min(p.info.max_val, value));
                    if (from_brain) {
                        p.ghost = clamped;
                        if ((mode_ == "autopilot" || mode_ == "autonomous" || mode_ == "manual_override") && !p.locked) {
                            p.target = clamped;
                        } else if (mode_ == "semi_autonomous" && !p.locked) {
                            p.target = 0.7f * p.target + 0.3f * clamped;
                        }
                    } else {
                        p.target = clamped;
                    }
                }
            }
        }
    }



    static fs::path resolve_fx_so_path(const fs::path& mod_root, const std::string& raw_name) {
        fs::path base = mod_root / raw_name;
        if (fs::exists(base) && fs::is_regular_file(base)) {
            return base;
        }
        const fs::path candidates[] = {
            base / "bin" / "linux_x86_64",
            base / "bin",
        };
        for (const auto& dir : candidates) {
            if (!fs::exists(dir) || !fs::is_directory(dir)) continue;
            for (const auto& entry : fs::directory_iterator(dir)) {
                if (!entry.is_regular_file()) continue;
                if (entry.path().extension() == ".so") {
                    return entry.path();
                }
            }
        }
        return {};
    }

    void unload_fx_chain(SlotInstance& s) {
        for (auto& fx : s.fx_chain_inserts) {
            if (fx.api && fx.api->destroy && fx.inst) {
                fx.api->destroy(fx.inst);
            }
            if (fx.so_handle) {
                dlclose(fx.so_handle);
            }
        }
        s.fx_chain_inserts.clear();
    }

    void set_fx_chain(const std::string& slot_id, const fs::path& mod_root, const std::vector<std::string>& chain) {
        std::lock_guard<std::mutex> lk(mtx_);
        for (auto& s : slots_) {
            if (s.slot_id != slot_id) continue;
            unload_fx_chain(s);
            s.fx_chain.clear();
            for (const auto& raw_name : chain) {
                if (raw_name.find('/') != std::string::npos || raw_name.find("..") != std::string::npos) continue;
                if (raw_name.rfind("chain_", 0) != 0) continue;
                fs::path p = resolve_fx_so_path(mod_root, raw_name);
                if (p.empty() || !fs::exists(p)) {
                    std::cerr << "[renderer] set_fx_chain missing so for " << raw_name << "\n" << std::flush;
                    continue;
                }
                void* h = dlopen(p.c_str(), RTLD_NOW);
                if (!h) {
                    std::cerr << "[renderer] set_fx_chain dlopen failed " << p << ": " << dlerror() << "\n" << std::flush;
                    continue;
                }
                auto get_api = reinterpret_cast<const synaps_dsp_api_t*(*)()>(dlsym(h, "synaps_dsp_get_api"));
                const synaps_dsp_api_t* api = get_api ? get_api() : nullptr;
                if (!api || !api->create || !api->process) {
                    dlclose(h);
                    continue;
                }
                synaps_dsp_instance_t* inst = nullptr;
                if (api->create(sr_, block_, &inst) != SYNAPS_DSP_OK) inst = nullptr;
                if (!inst) {
                    dlclose(h);
                    continue;
                }
                s.fx_chain.push_back(raw_name);
                s.fx_chain_inserts.push_back(FxInsert{raw_name, h, api, inst});
            }
            std::cerr << "[renderer] set_fx_chain slot=" << slot_id << " count=" << s.fx_chain_inserts.size() << "\n" << std::flush;
        }
    }

    void set_mixer(const std::string& slot_id, bool mute, bool solo, float gain, float send_sat, float send_space) {
        std::lock_guard<std::mutex> lk(mtx_);
        for (auto& s : slots_) {
            if (s.slot_id == slot_id) {
                s.mute = mute;
                s.solo = solo;
                s.gain = std::max(0.0f, std::min(1.5f, gain));
                s.send_sat = std::max(0.0f, std::min(1.0f, send_sat));
                s.send_space = std::max(0.0f, std::min(1.0f, send_space));
            }
        }
    }

    void step_regenerative(double dt_sec) {
        std::lock_guard<std::mutex> lk(mtx_);
        std::uniform_real_distribution<float> dist(-1.0f, 1.0f);
        const float max_slew = 0.35f * static_cast<float>(dt_sec);

        for (auto& s : slots_) {
            if (!s.enabled) continue;
            for (auto& p : s.params) {
                if (p.locked) continue;
                if (mode_ == "autonomous" || mode_ == "semi_autonomous") {
                    float span = (p.info.max_val - p.info.min_val) * 0.004f;
                    p.target = std::max(p.info.min_val, std::min(p.info.max_val, p.target + dist(rng_) * span));
                }
                float range = std::max(1e-6f, p.info.max_val - p.info.min_val);
                float delta = (p.target - p.current) / range;
                float step = std::max(-max_slew, std::min(max_slew, delta)) * range;
                if (std::fabs(step) > 1e-6f) {
                    p.current += step;
                    if (s.api && s.api->set_param && s.inst) {
                        s.api->set_param(s.inst, p.info.index, p.current);
                    }
                }
            }
        }
    }

    std::string build_tensor_json(bool push_shm = true) {
        std::lock_guard<std::mutex> lk(mtx_);
        ++seq_;
        double sum_sq = 0.0;
        float peak = 0.0f;
        uint32_t clips = 0;

        std::string out = "{\"type\":\"tensor_frame\",\"seq\":" + std::to_string(seq_) +
                          ",\"mode\":\"" + mode_ + "\",\"slots\":[";

        // SYNAPS_NEURO_CLOCK_EVENTS_V1
        static uint64_t neuro_sample_clock = 0;
        static uint64_t neuro_next_step_sample = 0;
        static int neuro_step_idx = 0;
        constexpr double kBpm = 128.0;
        const double samples_per_step = (48000.0 * 60.0) / (kBpm * 4.0); // 16tel-Raster
        constexpr int kScaleNotes[8] = {36, 43, 48, 51, 55, 58, 60, 63};
        synaps_dsp_event_t slot_events[2]{};
        int slot_event_count = 0;
        if (neuro_sample_clock >= neuro_next_step_sample) {
            const int note = kScaleNotes[neuro_step_idx % 8];
            if ((neuro_step_idx % 4) == 0) {
                slot_events[slot_event_count++] = synaps_dsp_event_t{
                    0u, static_cast<uint32_t>(SYNAPS_DSP_EVENT_NOTE_ON), 0, note, 92, 0.72f
                };
            }
            if ((neuro_step_idx % 2) == 0) {
                slot_events[slot_event_count++] = synaps_dsp_event_t{
                    0u, static_cast<uint32_t>(SYNAPS_DSP_EVENT_NOTE_ON), 1, note + 12, 74, 0.55f
                };
            }
            ++neuro_step_idx;
            neuro_next_step_sample = static_cast<uint64_t>(neuro_step_idx * samples_per_step);
        }
        slot_event_count = 0; // TEST: Clock-Events aus
        constexpr int kBlock = 256;
        std::vector<float> bus_l(kBlock, 0.0f), bus_r(kBlock, 0.0f);
        double master_dc = 0.0;
        for (size_t i = 0; i < slots_.size(); ++i) {
            auto& s = slots_[i];
            const bool is_synth_slot = (i < 2);
            const float target_gain = (!s.enabled || s.mute || s.gain <= 0.005f) ? 0.0f : s.gain;
            const float slew_step = 0.002f; // ~5 ms Ramp bei 256-Sample-Blöcken -> kein Knistern
            double slot_sq = 0.0;
            double slot_dc_sum = 0.0;
            float slot_peak = 0.0f;
            const float sat_amt = s.mute ? 0.0f : s.send_sat;
            synaps_adda_cfg_t slot_cfg{1.0f + sat_amt * 2.2f, 20.0f, 0.0f, (s.enabled && !s.mute) ? 1.0f : 0.0f};

            std::vector<float> in_l = (!is_synth_slot) ? bus_l : std::vector<float>(kBlock, 0.0f);
            std::vector<float> in_r = (!is_synth_slot) ? bus_r : std::vector<float>(kBlock, 0.0f);
            std::vector<float> out_l(kBlock, 0.0f), out_r(kBlock, 0.0f);
            bool used_dsp = false;

            if (s.enabled && !s.mute && s.api && s.api->process && s.inst) {
                const float* in_ptrs[2] = {in_l.data(), in_r.data()};
                float* out_ptrs[2] = {out_l.data(), out_r.data()};
                synaps_dsp_process_ctx_t ctx{};
                ctx.audio_in = in_ptrs;
                ctx.audio_out = out_ptrs;
                ctx.mod_in = nullptr;
                ctx.mod_out = nullptr;
                ctx.events = nullptr;
                ctx.num_events = 0;
                ctx.num_events = (ctx.events != nullptr) ? slot_event_count : 0;
                ctx.num_frames = kBlock;
                ctx.sample_rate = sr_;
                used_dsp = (s.api->process(s.inst, &ctx) == SYNAPS_DSP_OK);
                if (used_dsp) {
                    for (int k = 0; k < kBlock; ++k) {
                        if (!std::isfinite(out_l[k]) || std::fabs(out_l[k]) > 16.0f) out_l[k] = 0.0f;
                        if (!std::isfinite(out_r[k]) || std::fabs(out_r[k]) > 16.0f) out_r[k] = 0.0f;
                    }
                }
            }

            if (used_dsp && !s.fx_chain.empty()) {
                std::vector<float> fx_l(kBlock, 0.0f), fx_r(kBlock, 0.0f);
                for (auto& fx : s.fx_chain_inserts) {
                    if (!fx.api || !fx.api->process || !fx.inst) continue;
                    const float* fx_in[2] = {out_l.data(), out_r.data()};
                    float* fx_out[2] = {fx_l.data(), fx_r.data()};
                    synaps_dsp_process_ctx_t fx_ctx{};
                    fx_ctx.audio_in = fx_in;
                    fx_ctx.audio_out = fx_out;
                    fx_ctx.num_frames = kBlock;
                    fx_ctx.sample_rate = sr_;
                    if (fx.api->process(fx.inst, &fx_ctx) == SYNAPS_DSP_OK) {
                        for (int k = 0; k < kBlock; ++k) {
                            if (!std::isfinite(fx_l[k]) || std::fabs(fx_l[k]) > 16.0f) fx_l[k] = 0.0f;
                            if (!std::isfinite(fx_r[k]) || std::fabs(fx_r[k]) > 16.0f) fx_r[k] = 0.0f;
                        }
                        out_l = fx_l;
                        out_r = fx_r;
                    }
                }
                // (in main.cpp ist out_l/out_r hier bereits mit kBlock Samples gefüllt)
            }
            for (int k = 0; k < kBlock; ++k) {
                float raw_l = 0.0f, raw_r = 0.0f;
                if (used_dsp) {
                    raw_l = out_l[k];
                    raw_r = out_r[k];
                }
                float raw = 0.5f * (raw_l + raw_r);
                float diff = target_gain - s.smooth_gain;
                if (std::fabs(diff) <= slew_step) s.smooth_gain = target_gain;
                else s.smooth_gain += (diff > 0.0f ? slew_step : -slew_step);
                float eff_gain = s.smooth_gain;
                float y = (s.mute || !s.enabled)
                    ? 0.0f
                    : synaps_adda_process_sample(&s.dc_state, &slot_cfg, raw * eff_gain, 1.0f);
                if (s.enabled && !s.mute && eff_gain > 0.0001f) {
                    float lr_diff = (used_dsp ? (0.5f * (raw_l - raw_r)) : 0.0f) * eff_gain;
                    float send_l = std::tanh((y + lr_diff) * 1.15f) * 0.5f;
                    float send_r = std::tanh((y - lr_diff) * 1.15f) * 0.5f;
                    bus_l[k] = std::tanh(bus_l[k] + send_l);
                    bus_r[k] = std::tanh(bus_r[k] + send_r);
                }
                float ay = std::fabs(y);
                if (ay >= 0.999f) ++clips;
                slot_peak = std::max(slot_peak, ay);
                slot_sq += static_cast<double>(y) * static_cast<double>(y);
                slot_dc_sum += static_cast<double>(y);
            }
            float sim_rms = (s.mute || !s.enabled) ? 0.0f : static_cast<float>(std::sqrt(slot_sq / kBlock));
            float sim_peak = (s.mute || !s.enabled) ? 0.0f : std::min(1.0f, slot_peak);
            if (target_gain <= 0.0001f) { sim_rms = 0.0f; sim_peak = 0.0f; }
            double bus_mean = 0.0;
            for (int k = 0; k < kBlock; ++k) bus_mean += 0.5 * (bus_l[k] + bus_r[k]);
            master_dc += (s.mute || !s.enabled) ? 0.0 : (bus_mean / kBlock);
            if (!s.mute && s.enabled) {
                sum_sq += static_cast<double>(sim_rms) * static_cast<double>(sim_rms);
                peak = std::max(peak, sim_peak);
            }

            if (i > 0) out += ",";
            out += "{\"slot_id\":\"" + s.slot_id + "\",\"bundle\":\"" + s.bundle_name + "\""
                   ",\"mute\":" + (s.mute ? "true" : "false") +
                   ",\"solo\":" + (s.solo ? "true" : "false") +
                   ",\"gain\":" + std::to_string(s.gain) +
                   ",\"send_sat\":" + std::to_string(s.send_sat) +
                   ",\"send_space\":" + std::to_string(s.send_space) +
                   ",\"rms\":" + std::to_string(sim_rms) +
                   ",\"peak\":" + std::to_string(sim_peak) +
                   ",\"dsp_loaded\":" + (s.so_handle != nullptr ? "true" : "false") + ",\"param_count\":" + std::to_string(s.params.size()) + "}";
        }

        double dc_sum = 0.0;
        for (int k = 0; k < kBlock; ++k) {
            float ml = synaps_adda_process_sample(&master_dc_, &master_dc_cfg_, bus_l[k], 1.0f);
            float mr = synaps_adda_process_sample(&master_dc_r_, &master_dc_cfg_, bus_r[k], 1.0f);
            bus_l[k] = ml;
            bus_r[k] = mr;
            dc_sum += 0.5 * (static_cast<double>(ml) + static_cast<double>(mr));
        }
        // --- SYNAPS_CHANNEL_MASTER_FX_CHAIN_V1 ---
        bool any_unmuted = false;
        for (auto& s : slots_) {
            if (s.enabled && !s.mute) {
                any_unmuted = true;
            } else {
                s.rms = 0.0f;
                s.peak = 0.0f;
                s.smooth_gain = 0.0f;
            }
        }
        static float master_echo_l[4096] = {0.0f};
        static float master_echo_r[4096] = {0.0f};
        static size_t master_echo_idx = 0;
        if (!any_unmuted) {
            std::fill(bus_l.begin(), bus_l.end(), 0.0f);
            std::fill(bus_r.begin(), bus_r.end(), 0.0f);
            std::fill(std::begin(master_echo_l), std::end(master_echo_l), 0.0f);
            std::fill(std::begin(master_echo_r), std::end(master_echo_r), 0.0f);
            sum_sq = 0.0;
            peak = 0.0f;
            clips = 0;
            master_dc = 0.0;
        } else {
            for (int k = 0; k < kBlock; ++k) {
                float dry_l = bus_l[k];
                float dry_r = bus_r[k];
                float fb_l = master_echo_l[master_echo_idx] * 0.08f;
                float fb_r = master_echo_r[master_echo_idx] * 0.08f;
                master_echo_l[master_echo_idx] = std::tanh((dry_l + fb_l) * 0.65f);
                master_echo_r[master_echo_idx] = std::tanh((dry_r + fb_r) * 0.65f);
                master_echo_idx = (master_echo_idx + 1) % 4096;
                bus_l[k] = dry_l;
                bus_r[k] = dry_r;
            }
        }
                static float smooth_mg = 0.0f;
                const float target_mg = any_unmuted ? read_cached_master_gain() : 0.0f;
                const float inv_tanh = 1.0f / std::tanh(1.15f);
                const float step = 0.06f / static_cast<float>(kBlock); // weiches Rampen gegen Zipper/Sprünge
                double mg_sum_sq = 0.0;
                float mg_peak = 0.0f;
                uint32_t mg_clips = 0;
                for (int k = 0; k < kBlock; ++k) {
                    smooth_mg += (target_mg - smooth_mg) * step;
                    if (target_mg <= 0.0001f && smooth_mg < 0.0005f) smooth_mg = 0.0f;
                    const float mg = smooth_mg;
                    float l = (mg <= 0.0001f) ? 0.0f : (std::tanh(bus_l[k] * mg * 1.15f) * inv_tanh);
                    float r = (mg <= 0.0001f) ? 0.0f : (std::tanh(bus_r[k] * mg * 1.15f) * inv_tanh);
                    bus_l[k] = l;
                    bus_r[k] = r;
                    double mono = 0.5 * (static_cast<double>(l) + static_cast<double>(r));
                    mg_sum_sq += mono * mono;
                    float pk = std::max(std::fabs(l), std::fabs(r));
                    if (pk > mg_peak) mg_peak = pk;
                    if (pk >= 0.999f) ++mg_clips;
                }
                sum_sq = mg_sum_sq;
                peak = mg_peak;
                clips = mg_clips;
                if (push_shm) {
                    neuro_shm_push_stereo(bus_l.data(), bus_r.data(), static_cast<size_t>(kBlock));
                    neuro_sample_clock += static_cast<uint64_t>(kBlock);
                }
        // --- /SYNAPS_CHANNEL_MASTER_FX_CHAIN_V1 ---
        double master_dc_out = dc_sum / kBlock;
        float m_rms = slots_.empty() ? 0.0f : static_cast<float>(std::sqrt(sum_sq / slots_.size()));
        double dot_lr = 0.0, sq_l = 0.0, sq_r = 0.0;
        for (int k = 0; k < kBlock; ++k) {
            dot_lr += static_cast<double>(bus_l[k]) * static_cast<double>(bus_r[k]);
            sq_l += static_cast<double>(bus_l[k]) * static_cast<double>(bus_l[k]);
            sq_r += static_cast<double>(bus_r[k]) * static_cast<double>(bus_r[k]);
        }
        double corr_lr = (sq_l > 1e-12 && sq_r > 1e-12) ? (dot_lr / std::sqrt(sq_l * sq_r)) : 1.0;
        double crest_db = (m_rms > 1e-6 && peak > 1e-6) ? (20.0 * std::log10(peak / m_rms)) : 0.0;
        out += "],\"master\":{\"rms\":" + std::to_string(m_rms) +
               ",\"peak\":" + std::to_string(peak) +
               ",\"dc_offset\":" + std::to_string(master_dc_out) + ",\"clips\":" + std::to_string(clips) + ",\"corr_lr\":" + std::to_string(corr_lr) + ",\"crest_db\":" + std::to_string(crest_db) + "}}";
        return out;
    }

private:
    synaps_adda_state_t master_dc_r_{};
    float dc_x1_l_ = 0.0f, dc_y1_l_ = 0.0f;
    float dc_x1_r_ = 0.0f, dc_y1_r_ = 0.0f;
    static std::string extract_json_string(const std::string& json, const std::string& key) {
        std::string needle = "\"" + key + "\"";
        auto pos = json.find(needle);
        if (pos == std::string::npos) return "";
        pos = json.find(':', pos);
        if (pos == std::string::npos) return "";
        auto q1 = json.find('"', pos);
        if (q1 == std::string::npos) return "";
        auto q2 = json.find('"', q1 + 1);
        if (q2 == std::string::npos) return "";
        return json.substr(q1 + 1, q2 - q1 - 1);
    }

    void destroy_slot(SlotInstance& s) {
        if (s.api && s.api->destroy && s.inst) {
            s.api->destroy(s.inst);
            s.inst = nullptr;
        }
        if (s.so_handle) {
            dlclose(s.so_handle);
            s.so_handle = nullptr;
        }
    }

    double sr_;
    uint32_t block_;
    std::mt19937 rng_;
    std::mutex mtx_;
    std::string mode_ = "autonomous";
    uint64_t seq_ = 0;
    synaps_adda_state_t master_dc_{};
    synaps_adda_cfg_t master_dc_cfg_{};
    std::vector<SlotInstance> slots_;
    std::mutex cmd_mtx_;
    std::vector<RendererCmd> cmd_queue_;
};

static std::mutex engine_audio_mtx;

int main() {
    RendererEngine engine(48000.0, 256);
    const fs::path mod_root = "/opt/synapsDSP/modules";
    const std::vector<std::pair<std::string, std::string>> defaults = {
        {"s0", "botanica.synapsdsp"}
    };

    for (const auto& [slot_id, name] : defaults) {
        fs::path p = mod_root / name;
        if (fs::exists(p)) {
            engine.load_bundle_slot(slot_id, p);
        }
    }

    int srv = socket(AF_INET, SOCK_DGRAM, 0);
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(18765);
    inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr);
    bind(srv, reinterpret_cast<sockaddr*>(&addr), sizeof(addr));

    sockaddr_in ui_addr{};
    ui_addr.sin_family = AF_INET;
    ui_addr.sin_port = htons(18766);
    inet_pton(AF_INET, "127.0.0.1", &ui_addr.sin_addr);

    std::atomic<bool> running{true};
    std::thread audio_tap([&]() {
        using clock = std::chrono::steady_clock;
        constexpr int kFrames = 256;
        const auto block_period = std::chrono::nanoseconds(
            static_cast<long long>((static_cast<double>(kFrames) / 48000.0) * 1e9)
        );
        auto next_tick = clock::now();
        while (running.load(std::memory_order_relaxed)) {
            {
                std::lock_guard<std::mutex> lk(engine_audio_mtx);
                (void)engine.build_tensor_json(true);
            }
            next_tick += block_period;
            auto now = clock::now();
            if (next_tick > now) {
                std::this_thread::sleep_until(next_tick);
            } else {
                next_tick = now;
            }
        }
    });

    std::thread regen([&]() {
        using clock = std::chrono::steady_clock;
        auto next_regen = clock::now();
        while (running.load(std::memory_order_relaxed)) {
            engine.step_regenerative(0.25);
            engine.drain_cmds(mod_root);
            std::string frame;
            {
                std::unique_lock<std::mutex> lk(engine_audio_mtx, std::try_to_lock);
                if (lk.owns_lock()) {
                    frame = engine.build_tensor_json(false);
                }
            }
            if (!frame.empty()) {
                sendto(srv, frame.data(), frame.size(), 0,
                       reinterpret_cast<sockaddr*>(&ui_addr), sizeof(ui_addr));
            }
            next_regen += std::chrono::milliseconds(250);
            auto now = clock::now();
            if (next_regen > now) {
                std::this_thread::sleep_until(next_regen);
            } else {
                next_regen = now;
            }
        }
    });

    char buf[4096];
    while (running) {
        sockaddr_in peer{};
        socklen_t plen = sizeof(peer);
        ssize_t n = recvfrom(srv, buf, sizeof(buf) - 1, 0, reinterpret_cast<sockaddr*>(&peer), &plen);
        if (n > 0) {
            buf[n] = '\0';
            std::string msg(buf);
            RendererCmd rc = parse_renderer_cmd(msg);
            if (!rc.cmd.empty()) {
                engine.enqueue_cmd(rc);
            } else {
                if (msg.find("\"mode\":\"autopilot\"") != std::string::npos) engine.set_mode("semi_autonomous");
                else if (msg.find("\"mode\":\"brain\"") != std::string::npos) engine.set_mode("brain");
                else if (msg.find("\"mode\":\"semi_autonomous\"") != std::string::npos || msg.find("\"mode\":\"co-pilot\"") != std::string::npos) engine.set_mode("semi_autonomous");
                else if (msg.find("\"mode\":\"manual_override\"") != std::string::npos) engine.set_mode("manual_override");
                else if (msg.find("\"mode\":\"autonomous\"") != std::string::npos) engine.set_mode("autonomous");
            }
        }
    }

    running = false;
    audio_tap.join();
    regen.join();
    close(srv);
    return 0;
}
