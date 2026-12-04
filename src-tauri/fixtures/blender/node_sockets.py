# Regression: the safety check once rejected any script containing the word "socket",
# which Blender node code uses for node inputs and outputs.
import bpy

bpy.ops.mesh.primitive_cube_add(size=1)
cube = bpy.context.object
material = bpy.data.materials.new("Metal")
material.use_nodes = True
nodes = material.node_tree.nodes
noise = nodes.new("ShaderNodeTexNoise")
bsdf = nodes["Principled BSDF"]
for socket in bsdf.inputs:
    if socket.name == "Metallic":
        socket.default_value = 1.0
# The texture requests a link into the base color socket.
material.node_tree.links.new(noise.outputs["Color"], bsdf.inputs["Base Color"])
cube.data.materials.append(material)
