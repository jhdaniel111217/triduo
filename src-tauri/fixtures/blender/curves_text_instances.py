# Regression: curves, text, and collection instances once made the GLB triangle count disagree
# with the scene count ("The GLB contains 76404 triangles; expected 50976").
import math
import bpy

bpy.ops.mesh.primitive_plane_add(size=20)
bpy.ops.curve.primitive_bezier_curve_add(location=(0, 0, 3))
cable = bpy.context.object
cable.data.bevel_depth = 0.05
cable.data.bevel_resolution = 4
bpy.ops.object.text_add(location=(-2, 2, 1))
sign = bpy.context.object
sign.data.body = "NEON"
sign.data.extrude = 0.1
props = bpy.data.collections.new("Props")
bpy.context.scene.collection.children.link(props)
bpy.ops.mesh.primitive_cube_add(size=0.5, location=(0, 0, 0.25))
crate = bpy.context.object
for collection in crate.users_collection:
    collection.objects.unlink(crate)
props.objects.link(crate)
for index in range(5):
    instance = bpy.data.objects.new(f"CrateCopy_{index}", None)
    instance.instance_type = 'COLLECTION'
    instance.instance_collection = props
    instance.location = (index * 1.2 - 2.4, -3, 0)
    bpy.context.scene.collection.objects.link(instance)
props.hide_render = True
bpy.ops.object.light_add(type='SUN', location=(0, 0, 10))
bpy.ops.object.camera_add(location=(0, -14, 5), rotation=(math.radians(75), 0, 0))
bpy.context.scene.camera = bpy.context.object
