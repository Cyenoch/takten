//! Validate the renderer-generated WGSL with the same Naga version as the device.
use std::process::Command;
use wgpu::naga::{self, ShaderStage, valid};

#[test]
fn native_spatial_programs_provide_compatible_shadow_passes() {
    let output = Command::new("bun")
        .current_dir(env!("CARGO_MANIFEST_DIR"))
        .args([
            "-e",
            r#"
            import {spatialShaders} from "../backends/render-native/src/testing/spatialShaders";
            import {preparePostPrograms} from "../backends/render-native/src/spatialPost.wgsl";
            import {spatialWgsl} from "../backends/render-native/src/spatial.wgsl";
            import {compileSpatialShaderSource} from "../tools/build/src/shaders/project";
            const shore = compileSpatialShaderSource(`// @spatial shore
              fn effect(uv: vec2<f32>) -> vec4<f32> {
                return shoreSurface(vec3<f32>(1.0), 1.0, 1.0, vec2<f32>(0.0));
              }`, "shore.shader.wgsl");
            spatialShaders.push(spatialWgsl(shore));
            const post = [];
            preparePostPrograms("auto", (_, source) => post.push(source));
            process.stdout.write([spatialShaders.join("\0"), post.join("\0")].join("\x01"));
        "#,
        ])
        .output()
        .expect("Bun is required to generate the native spatial WGSL");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let shaders = String::from_utf8(output.stdout).unwrap();
    let (geometry, post) = shaders.split_once('\x01').unwrap();
    for (program, source) in geometry.split('\0').enumerate() {
        let module = naga::front::wgsl::parse_str(source)
            .unwrap_or_else(|e| panic!("program {program}: {}", e.emit_to_string(source)));
        let info = valid::Validator::new(
            valid::ValidationFlags::all(),
            valid::Capabilities::default(),
        )
        .validate(&module)
        .unwrap_or_else(|e| panic!("program {program}: {}", e.emit_to_string(source)));
        for (name, stage) in [
            ("shadowVertex", ShaderStage::Vertex),
            ("localShadowVertex", ShaderStage::Vertex),
            ("shadowFragment", ShaderStage::Fragment),
            ("outlineVertex", ShaderStage::Vertex),
            ("outlineFragment", ShaderStage::Fragment),
        ] {
            let index = module
                .entry_points
                .iter()
                .position(|entry| entry.name == name && entry.stage == stage)
                .unwrap_or_else(|| panic!("program {program} lacks {name}"));
            let pipeline = info.get_entry_point(index);
            for (handle, global) in module.global_variables.iter() {
                if global.binding.as_ref().is_some_and(|slot| slot.group == 1) {
                    assert!(
                        pipeline[handle].is_empty(),
                        "program {program}, {name}: {:?} samples the scene while rendering depth",
                        global.name
                    );
                }
            }
        }
    }
    for (program, source) in post.split('\0').enumerate() {
        let module = naga::front::wgsl::parse_str(source)
            .unwrap_or_else(|e| panic!("camera pass {program}: {}", e.emit_to_string(source)));
        valid::Validator::new(
            valid::ValidationFlags::all(),
            valid::Capabilities::default(),
        )
        .validate(&module)
        .unwrap_or_else(|e| panic!("camera pass {program}: {}", e.emit_to_string(source)));
        for (name, stage) in [
            ("fullscreenVertex", ShaderStage::Vertex),
            ("mainFragment", ShaderStage::Fragment),
        ] {
            assert!(
                module
                    .entry_points
                    .iter()
                    .any(|entry| entry.name == name && entry.stage == stage),
                "camera pass {program} lacks {name}"
            );
        }
    }
}
