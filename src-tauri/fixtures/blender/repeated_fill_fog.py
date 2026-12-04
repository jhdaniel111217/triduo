# Regression: a forest of separate trees redrew slowly in Blender, and a fog box hid the
# scene in the gray preview. Repeated props must merge by area, and fog must not block views.
import math
import random
import bpy

random.seed(7)
needles = bpy.data.materials.new("Needles")
bpy.ops.mesh.primitive_plane_add(size=120)
for index in range(48):
    x, y = random.uniform(-50, 50), random.uniform(5, 50)
    bpy.ops.mesh.primitive_cone_add(vertices=8, radius1=1.5, depth=5, location=(x, y, 2.5))
    tree = bpy.context.object
    tree.name = f"Pine_{index:03d}"
    tree.data.materials.append(needles)
bpy.ops.mesh.primitive_cube_add(size=4, location=(0, 3, 2))
bpy.context.object.name = "Cabin"
bpy.ops.mesh.primitive_cube_add(size=90, location=(0, 25, 10))
fog = bpy.context.object
fog.name = "Fog"
volume = bpy.data.materials.new("Fog")
volume.use_nodes = True
tree = volume.node_tree
tree.nodes.remove(tree.nodes["Principled BSDF"])
scatter = tree.nodes.new("ShaderNodeVolumePrincipled")
scatter.inputs["Density"].default_value = 0.002
tree.links.new(scatter.outputs[0], tree.nodes["Material Output"].inputs["Volume"])
fog.data.materials.append(volume)
bpy.ops.object.light_add(type='SUN', location=(0, 0, 20))
bpy.context.object.data.energy = 4
bpy.ops.object.camera_add(location=(0, -20, 5), rotation=(math.radians(82), 0, 0))
bpy.context.scene.camera = bpy.context.object
